import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {
  Browser,
  BrowserContext,
  CDPSession,
  Page,
  Route,
} from "playwright";
import type { Evidence, QuestionForm } from "../server/questions.js";
import {
  choiceForm,
  createFixture,
  type Fixture,
  browserTest as test,
  until,
} from "./fixtures.js";

const wordsForm: QuestionForm = {
  version: 1,
  questions: [
    { id: "name", kind: "free-text", label: "Name the mode", required: true },
  ],
};

async function asked(
  f: Fixture,
  form: QuestionForm,
  label: string,
  deadline?: number,
  evidence: Evidence = [],
) {
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    {
      commandId: randomUUID(),
      form: {
        ...form,
        // The label is the first question's, and the card's title.
        questions: [
          { ...form.questions[0]!, label },
          ...form.questions.slice(1),
        ],
      },
      evidence,
      ...(deadline ? { deadline: new Date(deadline).toISOString() } : {}),
    },
    f.service.access(),
    () => {},
  );
  return response.decision.id;
}

const status = (f: Fixture, id: string) =>
  f.db
    .prepare("SELECT status, dismissedAt FROM questions WHERE id = ?")
    .get(id) as { status: string; dismissedAt: number | null };

type Sent = { v: number; type: string; [key: string]: unknown };
/** What the page told the Mac app, which the test stands in for. */
const sent = (page: Page, type: string) =>
  page.evaluate(
    (type) =>
      (window as unknown as { sent: Sent[] }).sent.filter(
        (m) => m.type === type,
      ),
    type,
  );
const tell = (page: Page, type: string, more: object = {}) =>
  page.evaluate(
    (detail) => window.dispatchEvent(new CustomEvent("cab-mac", { detail })),
    { v: 1, type, ...more },
  );
const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

/** The popover page as the Mac app opens it, not yet signed in. */
async function openPopover(browser: Browser, origin: string) {
  const page = await openPage(browser, origin, "/today?app=mac&view=popover");
  await page.getByLabel("Password").waitFor();
  return page;
}

/** A page of the Mac app, which records what it is told. */
async function openPage(
  browser: Browser | BrowserContext,
  origin: string,
  path: string,
) {
  const page = await browser.newPage();
  await page.setViewportSize(
    path.includes("popover")
      ? { width: 380, height: 640 }
      : { width: 960, height: 720 },
  );
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    const sent: unknown[] = [];
    Object.assign(window, {
      sent,
      webkit: {
        messageHandlers: { cab: { postMessage: (m: unknown) => sent.push(m) } },
      },
    });
  });
  await page.goto(`${origin}${path}`);
  return page;
}

async function signInPopover(page: Page, password: string) {
  await page.getByLabel("Password").fill(password);
  await page.keyboard.press("Enter");
  await page.locator(".popover-page").waitFor();
}

// Longer than the half second in which a second action counts as a double tap.
const afterTap = (page: Page) => page.waitForTimeout(600);

test("the Mac popover answers, undoes, snoozes and dismisses by keyboard alone", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const first = await asked(f, choiceForm, "Who is the guide for?");
  const second = await asked(f, choiceForm, "Who reviews it?");
  const third = await asked(f, choiceForm, "Who ships it?");
  const page = await openPopover(browser, web.origin);
  await signInPopover(page, web.password);

  // One question, the others in a list, and none of the app's own navigation.
  await page.locator(`#decision-${first}`).waitFor();
  assert.equal(await page.locator("article.decision").count(), 1);
  assert.equal(await page.locator(".popover-others li").count(), 2);
  assert.equal(await page.locator(".shell-nav, .tab-bar").count(), 0);
  await until(async () => (await focusedId(page)) === `decision-${first}`);

  // Answered by key, the next question takes focus; Z brings the answered one back.
  await page.keyboard.press("2");
  await until(async () => (await focusedId(page)) === `decision-${second}`);
  await page.locator(".undo-bar").getByText("Team owners").waitFor();
  await page.keyboard.press("z");
  await until(async () => (await focusedId(page)) === `decision-${first}`);
  assert.equal(status(f, first).status, "open");

  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${second}`);
  await afterTap(page);
  // Typed without a pause: the menu takes the keys, never the question behind it.
  await page.keyboard.press("s");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await until(async () => (await focusedId(page)) === `decision-${third}`);
  await afterTap(page);
  await page.keyboard.press("d");
  await page.getByText("Nothing needs you").waitFor();
  await until(() => status(f, first).status === "answered", 10_000);
  await until(() => status(f, third).dismissedAt !== null, 10_000);
  await until(
    async () =>
      (await f.service.assistant.today(f.service.access())).snoozed[0]?.decision
        .id === second,
    10_000,
  );
});

test("Escape closes the Mac popover without undoing the answer, but an open menu takes it first", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const first = await asked(f, choiceForm, "Who is the guide for?");
  const words = await asked(f, wordsForm, "Name the mode");
  const page = await openPopover(browser, web.origin);
  await signInPopover(page, web.password);
  await page.locator(`#decision-${first}`).waitFor();
  await page.keyboard.press("s");
  await page.getByRole("menuitem").first().waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("menuitem").first().waitFor({ state: "hidden" });
  assert.deepEqual(await sent(page, "close"), []);

  await page.keyboard.press("1");
  // A question that asks for words starts in its field, and Escape closes from there too.
  const field = page.locator(`#decision-${words} textarea`);
  await until(() => field.evaluate((e) => e === document.activeElement));
  await page.keyboard.type("Dusk");
  await page.keyboard.press("Escape");
  assert.deepEqual(await sent(page, "close"), [{ v: 1, type: "close" }]);
  await until(() => status(f, first).status === "answered", 10_000);

  // Opened again, the words are still there and typing goes on.
  await tell(page, "hidden");
  await tell(page, "shown");
  await page.keyboard.type(" blue");
  assert.equal(await field.inputValue(), "Dusk blue");
});

test("the Mac popover reports its height and light, and opens the app's own links outside it", async (t, browser) => {
  let now = Date.now();
  const f = await createFixture(t, undefined, () => now);
  const web = await f.startWeb();
  const page = await openPopover(browser, web.origin);
  await until(async () => (await sent(page, "size")).length > 0);
  await signInPopover(page, web.password);
  await until(async () => (await sent(page, "lit")).at(-1)?.lit === false);

  const id = await asked(f, choiceForm, "Ship tonight?", now + 60_000);
  now += 1000;
  await page.locator(`#decision-${id}`).waitFor({ timeout: 10_000 });
  await until(async () => (await sent(page, "lit")).at(-1)?.lit === true);
  const height = await page
    .locator(".mac-popover")
    .evaluate((e) => Math.ceil(e.getBoundingClientRect().height));
  await until(async () => (await sent(page, "size")).at(-1)?.height === height);
  // No message carries more than its own fact, so none can carry a count.
  for (const m of [...(await sent(page, "lit")), ...(await sent(page, "size"))])
    assert.equal(Object.keys(m).length, 3);

  await page.getByRole("link", { name: "Open cab" }).click();
  assert.deepEqual(await sent(page, "open"), [
    { v: 1, type: "open", path: "/today" },
  ]);
  assert.equal(await page.locator(".popover-page").count(), 1);
});

test("the hidden Mac popover hands the app one alert for an at-risk question, not again after a reload, and only counts at risk for the badge", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await openPopover(browser, web.origin);
  const polled = page.waitForResponse("**/alerts/app");
  await signInPopover(page, web.password);
  await polled;
  await asked(f, choiceForm, "Who is the guide for?");
  const id = await asked(f, choiceForm, "Ship tonight?", Date.now() + 60_000);
  await until(async () => (await sent(page, "alert")).length > 0, 10_000);
  const [alert] = await sent(page, "alert");
  assert.equal(alert?.id, id);
  assert.match(
    String(alert?.path),
    new RegExp(`^/threads/[0-9a-f-]{36}\\?decision=${id}&from=alert$`),
  );
  await until(async () => (await sent(page, "badge")).at(-1)?.count === 1);

  const polledAgain = page.waitForResponse("**/alerts/app");
  await page.reload();
  await polledAgain;
  await tell(page, "shown");
  await page.waitForTimeout(500);
  assert.deepEqual(await sent(page, "alert"), []);
});

test("a request that never settles delays the Mac popover's next alert, and doesn't end them", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await openPopover(browser, web.origin);
  let polls = 0;
  // The first gives the page its place among the alerts; the second never settles.
  await page.route("**/alerts/app", (route) => {
    polls += 1;
    if (polls !== 2) return route.continue();
  });
  const polled = page.waitForResponse("**/alerts/app");
  await signInPopover(page, web.password);
  await polled;
  await asked(f, choiceForm, "Who is the guide for?");
  await until(() => polls === 2);
  const id = await asked(f, choiceForm, "Ship tonight?", Date.now() + 60_000);
  await until(async () => (await sent(page, "alert")).length > 0, 20_000);
  assert.equal((await sent(page, "alert"))[0]?.id, id);
});

test("a read of Today that never settles is abandoned, and a later poll still alerts the Mac app", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const id = await asked(f, choiceForm, "Ship tonight?", Date.now() + 60_000);
  const page = await openPopover(browser, web.origin);
  let reads = 0;
  await page.route("**/api/**/today", (route) => {
    reads += 1;
    if (reads > 1) return route.continue();
  });
  await signInPopover(page, web.password);
  await until(() => reads > 0);
  // Polls every 5s rather than 30s while open.
  await tell(page, "shown");
  await until(async () => (await sent(page, "alert")).length > 0, 20_000);
  assert.equal((await sent(page, "alert"))[0]?.id, id);
});

test("an ended session asks for sign-in in the Mac popover, shows no old question and puts out the light", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  await asked(f, choiceForm, "Ship tonight?", Date.now() + 60_000);
  const page = await openPopover(browser, web.origin);
  await signInPopover(page, web.password);
  await page.getByRole("heading", { name: "Ship tonight?" }).waitFor();
  await until(async () => (await sent(page, "lit")).at(-1)?.lit === true);
  await page.evaluate(async () => {
    const { csrfToken } = await (await fetch("/api/session")).json();
    await fetch("/api/logout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrfToken,
      },
      body: "{}",
    });
  });
  await tell(page, "shown");
  await page.getByLabel("Password").waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText("Ship tonight?").count(), 0);
  await until(async () => (await sent(page, "lit")).at(-1)?.lit === false);
});

test("every control in the Mac popover is at least 44px high", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  // More facts than the card shows at once, so the rest wait behind a disclosure.
  const facts: Evidence = Array.from({ length: 5 }, (_, n) => ({
    kind: "fact",
    label: `Fact ${n + 1}`,
    value: "Yes",
  }));
  const first = await asked(
    f,
    choiceForm,
    "Who is the guide for?",
    undefined,
    facts,
  );
  const words = await asked(f, wordsForm, "Name the mode");
  const page = await openPopover(browser, web.origin);
  const tall = async (where: string) => {
    const boxes = await page
      .locator("button, summary, a, textarea, select, input")
      .evaluateAll((controls) =>
        controls
          // A drawn radio button's row is what is pressed.
          .map((c) => c.closest("label.decision-option") ?? c)
          .filter((c) => c.checkVisibility())
          .map(
            (c) =>
              [
                c.getAttribute("aria-label") ?? c.textContent ?? c.id,
                c.getBoundingClientRect().height,
              ] as const,
          ),
      );
    assert.ok(boxes.length > 0, where);
    assert.deepEqual(
      boxes.filter(([, height]) => height < 44),
      [],
      where,
    );
  };
  await tall("sign-in");
  await signInPopover(page, web.password);
  await page.locator(`#decision-${first}`).waitFor();
  await page.locator(".decision-more > summary").waitFor();
  await tall("a choice with evidence");
  await page.keyboard.press("s");
  await page.getByRole("menuitem").first().waitFor();
  await tall("the Snooze menu");
  await page.keyboard.press("Escape");
  await page.keyboard.press("1");
  await page.locator(`#decision-${words} textarea`).waitFor();
  await page.locator(".undo-bar[data-shown]").waitFor();
  await tall("words and the Undo bar");
});

/** Both pages of the Mac app, which share one session, signed in through the window. */
async function openApp(
  browser: Browser,
  web: { origin: string; password: string },
) {
  const context = await browser.newContext();
  const window = await openPage(context, web.origin, "/today?app=mac");
  await window.getByLabel("Password").fill(web.password);
  await window.keyboard.press("Enter");
  await until(
    async () => (await sent(window, "session")).at(-1)?.signedIn === true,
  );
  const popover = await openPage(
    context,
    web.origin,
    "/today?app=mac&view=popover",
  );
  await popover.locator(".popover-page").waitFor();
  return { context, window, popover };
}

test("the Mac window has the web app's navigation without Sign out, follows the app's menus and says what it shows", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const { context, window: page } = await openApp(browser, web);
  // Below 1100px the header's menu holds it; from there it is the sidebar.
  await page.getByRole("button", { name: "Menu" }).click();
  await page.getByRole("link", { name: "Threads", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.getByRole("link", { name: "Threads", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Sign out", exact: true }).count(),
    0,
  );
  assert.equal(await page.getByRole("button", { name: "Alerts" }).count(), 0);
  assert.deepEqual((await sent(page, "page")).at(-1)?.title, "Today");

  await tell(page, "go", { path: "/tasks" });
  await until(async () => (await sent(page, "page")).at(-1)?.path === "/tasks");
  assert.equal((await sent(page, "page")).at(-1)?.title, "Tasks");
  // Only an address of this service, and only a message the page knows.
  await tell(page, "go", { path: "//example.com/" });
  await tell(page, "go", { path: "/threads", extra: "1" });
  await page.goBack();
  await until(async () => (await sent(page, "page")).at(-1)?.path !== "/tasks");
  assert.match(page.url(), /\/today/);

  // The address no longer says so after a reload, but the page is still in the app.
  await tell(page, "go", { path: "/settings" });
  await until(() => new URL(page.url()).pathname === "/settings");
  await page.reload();
  await until(
    async () => (await sent(page, "page")).at(-1)?.path === "/settings",
  );
  assert.equal(
    await page.getByRole("button", { name: "Sign out", exact: true }).count(),
    0,
  );
  await context.close();
});

test("the Mac window's top row and headings move or zoom the window, and its controls don't", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await openPage(browser, web.origin, "/settings?app=mac");
  const moves = async () =>
    (await sent(page, "drag")).length + (await sent(page, "zoom")).length;
  await page.getByLabel("Password").click();
  assert.equal(await moves(), 0);
  await page.mouse.click(5, 5);
  assert.equal((await sent(page, "drag")).length, 1, "the sign-in form");
  await page.getByLabel("Password").fill(web.password);
  await page.keyboard.press("Enter");
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.locator(".shell-sign").click();
  await page.locator("h1.page-heading").click();
  assert.equal((await sent(page, "drag")).length, 3);
  await page.locator("h1.page-heading").dblclick();
  assert.equal((await sent(page, "zoom")).length, 1);
  const before = await moves();
  await page.getByRole("heading", { name: "Check-ins" }).click();
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await until(() => new URL(page.url()).pathname === "/tasks");
  assert.equal(await moves(), before);
});

test("the Mac window's Settings show and change the app's own settings", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await openPage(browser, web.origin, "/settings?app=mac");
  await page.setViewportSize({ width: 1180, height: 780 });
  await page.getByLabel("Password").fill(web.password);
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Check-ins" }).waitFor();
  const mac = page.getByRole("region", { name: "This Mac" });
  // An app that says nothing of its settings has no section.
  assert.equal(await mac.count(), 0);
  const changes = async () =>
    (await sent(page, "setting")).map(({ change }) => change);
  assert.deepEqual((await changes()).at(-1), "read");
  const settings = {
    shortcut: "⌥Space",
    standardShortcut: "⌥Space",
    recording: false,
    available: true,
    notifications: "allowed",
    login: "off",
  };
  const show = (more: object) =>
    tell(page, "settings", { ...settings, ...more });

  await show({});
  await mac.getByText("On", { exact: true }).waitFor();
  assert.equal(
    await mac.getByRole("button", { name: "Use ⌥Space" }).count(),
    0,
  );
  await mac.getByRole("button", { name: "Change ⌥Space" }).click();
  const login = mac.getByRole("switch", { name: "Open at login" });
  assert.equal(await login.isChecked(), false);
  await login.click();
  await mac.getByRole("button", { name: "Change service address" }).click();
  assert.deepEqual((await changes()).slice(-3), [
    "recordShortcut",
    "openAtLogin",
    "changeAddress",
  ]);
  // The switch shows what macOS did, not what was pressed.
  assert.equal(await login.isChecked(), false);

  await show({ recording: true });
  await mac.getByRole("button", { name: "Type a shortcut" }).click();
  await show({
    shortcut: "F5",
    available: false,
    notifications: "undecided",
    login: "needsApproval",
  });
  await mac.getByText("F5 isn't available").waitFor();
  assert.equal(await login.isChecked(), true);
  await mac.getByRole("button", { name: "Use ⌥Space" }).click();
  await mac.getByRole("button", { name: "Allow notifications" }).click();
  await mac.getByRole("button", { name: /login items/ }).click();
  await show({ notifications: "denied" });
  await mac.getByRole("button", { name: /for notifications/ }).click();
  assert.deepEqual((await changes()).slice(-5), [
    "stopRecording",
    "useStandardShortcut",
    "allowNotifications",
    "openLoginSettings",
    "openNotificationSettings",
  ]);

  // Leaving gives the keys back.
  await page.getByRole("link", { name: "Tasks", exact: true }).click();
  await until(async () => (await changes()).at(-1) === "stopRecording");
});

test("the Mac app's menus act on the open question, and it sends what waits for Undo before it quits", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const first = await asked(f, choiceForm, "Who is the guide for?");
  const second = await asked(f, choiceForm, "Who reviews it?");
  const { context, window: page } = await openApp(browser, web);
  await page.locator(`#decision-${first}`).waitFor();
  await tell(page, "act", { action: "dismiss" });
  await page.locator(`#decision-${second}`).waitFor();
  await tell(page, "act", { action: "undo" });
  await page.locator(`#decision-${first}`).waitFor();
  assert.equal(status(f, first).dismissedAt, null);
  await afterTap(page);
  await tell(page, "act", { action: "snooze" });
  await page.getByRole("menuitem").first().waitFor();
  await page.keyboard.press("Escape");
  await tell(page, "act", { action: "answer" });
  await page.locator(`#decision-${second}`).waitFor();
  await tell(page, "settle");
  await until(async () => (await sent(page, "settled")).length > 0);
  assert.deepEqual(await sent(page, "settled"), [
    { v: 1, type: "settled", sent: true },
  ]);
  assert.equal(status(f, first).status, "answered");
  await context.close();
});

test("signing out in the Mac window signs its popover out, and both ask for sign-in again", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const words = await asked(f, wordsForm, "Name the mode");
  const { context, window: page, popover } = await openApp(browser, web);
  await popover.locator(`#decision-${words} textarea`).fill("Dusk");

  await tell(page, "signOut");
  await page.getByLabel("Password").waitFor();
  assert.equal((await sent(page, "signedOut")).length, 1);
  assert.equal((await sent(page, "session")).at(-1)?.signedIn, false);
  assert.equal(await page.getByText("Name the mode").count(), 0);
  // As the app passes on.
  await tell(popover, "signedOut");
  await popover.getByLabel("Password").waitFor();
  assert.equal(await popover.getByText("Name the mode").count(), 0);

  // Signed in again in the window, the popover follows, without the words typed before.
  await page.getByLabel("Password").fill(web.password);
  await page.keyboard.press("Enter");
  await until(
    async () => (await sent(page, "session")).at(-1)?.signedIn === true,
  );
  await tell(popover, "session");
  const field = popover.locator(`#decision-${words} textarea`);
  await field.waitFor();
  assert.equal(await field.inputValue(), "");

  // Ended without a sign-out, the popover finds out when it is told to look.
  await page.context().clearCookies();
  await tell(popover, "session");
  await popover.getByLabel("Password").waitFor();
  assert.equal((await sent(popover, "session")).at(-1)?.signedIn, false);
  await context.close();
});

test("a password typed in the Mac window signs in at once though the popover replaced its session after a sign-out", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const { context, window: page, popover } = await openApp(browser, web);
  const [ended] = await context.cookies();
  assert.ok(ended);
  // Both pages re-read the session with the ended cookie, and the popover's reply lands last.
  let popoverAsked = () => {};
  const hasAsked = new Promise<void>((resolve) => {
    popoverAsked = resolve;
  });
  let windowRead = () => {};
  const hasRead = new Promise<void>((resolve) => {
    windowRead = resolve;
  });
  const reread = async (route: Route) => {
    const response = await route.fetch({
      headers: {
        ...route.request().headers(),
        cookie: `${ended.name}=${ended.value}`,
      },
    });
    await route.fulfill({ response });
  };
  await page.route(
    "**/api/session",
    async (route) => {
      await hasAsked;
      await reread(route);
      windowRead();
    },
    { times: 1 },
  );
  await popover.route(
    "**/api/session",
    async (route) => {
      popoverAsked();
      await hasRead;
      await reread(route);
    },
    { times: 1 },
  );
  const logins: number[] = [];
  page.on("response", (response) => {
    if (response.url().endsWith("/api/login")) logins.push(response.status());
  });
  await tell(page, "signOut");
  await until(async () => (await sent(page, "signedOut")).length === 1);
  await tell(popover, "signedOut");
  await popover.getByLabel("Password").waitFor();

  await page.getByLabel("Password").fill(web.password);
  await page.keyboard.press("Enter");
  await until(
    async () => (await sent(page, "session")).at(-1)?.signedIn === true,
  );
  // The first was refused for its session alone.
  assert.deepEqual(logins, [403, 200]);
  await context.close();
});

test("asked to settle, the Mac app's pages say when an ended session or a stopped service left an answer unconfirmed", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const first = await asked(f, choiceForm, "Who is the guide for?");
  const { context, window: page, popover } = await openApp(browser, web);
  /** What the page answers, and that it does so well before the app stops waiting. */
  const settle = async (page: Page) => {
    const before = (await sent(page, "settled")).length;
    await tell(page, "settle");
    await until(async () => (await sent(page, "settled")).length > before);
    return (await sent(page, "settled")).at(-1)?.sent;
  };
  await popover.locator(`#decision-${first}`).waitFor();
  await page.locator(`#decision-${first}`).waitFor();

  // Answered in both, and the session ends before either is sent: a page that finds that out by
  // itself replaces the question with the sign-in form, which covers a held answer.
  for (const shown of [popover, page]) {
    await shown.locator(`#decision-${first}`).focus();
    await shown.keyboard.press("1");
  }
  await context.clearCookies();
  for (const shown of [popover, page]) {
    assert.equal(await settle(shown), false);
    await shown.getByLabel("Password").waitFor();
    assert.equal(await settle(shown), false);
    // Loaded again, only the tab's storage holds it.
    await shown.reload();
    await shown.getByLabel("Password").waitFor();
    assert.equal(await settle(shown), false);
  }
  assert.equal(status(f, first).status, "open");

  // Signed in again it is sent, and nothing is left to ask about, signed in or out.
  await page.getByLabel("Password").fill(web.password);
  await page.keyboard.press("Enter");
  await until(() => status(f, first).status === "answered", 10_000);
  await until(async () => (await settle(page)) === true, 10_000);
  await context.clearCookies();
  await page.reload();
  await page.getByLabel("Password").waitFor();
  assert.equal(await settle(page), true);

  // Answered with the service stopped, then loaded again without it.
  await page.getByLabel("Password").fill(web.password);
  await page.keyboard.press("Enter");
  const second = await asked(f, choiceForm, "Who reviews it?");
  await page.locator(`#decision-${second}`).waitFor({ timeout: 10_000 });
  await context.route("**/api/**", (route) => route.abort());
  await page.locator(`#decision-${second}`).focus();
  await page.keyboard.press("1");
  assert.equal(await settle(page), false);
  assert.equal(status(f, second).status, "open");
  await page.reload();
  await page.getByText("Sign-in service unavailable").waitFor();
  assert.equal(await settle(page), false);
  await context.close();
});

test("the menu bar item stays unlit while the Mac popover is open, also when it signs in there", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const id = await asked(f, choiceForm, "Ship tonight?", Date.now() + 60_000);
  const page = await openPopover(browser, web.origin);
  await tell(page, "shown");
  await signInPopover(page, web.password);
  await page.locator(`#decision-${id}`).waitFor();
  await until(async () => (await sent(page, "lit")).length > 0);
  assert.ok((await sent(page, "lit")).every(({ lit }) => lit === false));
  await tell(page, "hidden");
  await until(async () => (await sent(page, "lit")).at(-1)?.lit === true);
  await tell(page, "shown");
  await until(async () => (await sent(page, "lit")).at(-1)?.lit === false);
});

test("an unconfirmed End snooze keeps its Retry in the Mac popover while another question is shown", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  // At risk, so it stays among the questions although it is snoozed.
  const id = await asked(f, choiceForm, "Ship tonight?", Date.now() + 60_000);
  const other = await asked(f, choiceForm, "Who reviews it?");
  await f.service.assistant.snoozeDecision(
    id,
    { commandId: randomUUID(), until: Date.now() + 3_600_000 },
    f.service.access(),
    () => {},
  );
  const page = await openPopover(browser, web.origin);
  await signInPopover(page, web.password);
  await page.locator(`#decision-${id}`).waitFor();
  const snooze = "**/api/**/snooze";
  await page.route(snooze, (route) => route.abort());
  await page.getByRole("button", { name: "End snooze" }).click();
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  await page.locator(`#decision-${id}`).focus();
  await page.keyboard.press("j");
  await page.locator(`#decision-${other}`).waitFor();
  assert.equal(await retry.count(), 0);
  await page.keyboard.press("k");
  await page.unroute(snooze);
  await retry.click();
  await page.getByRole("button", { name: "End snooze" }).waitFor({
    state: "detached",
  });
});

/**
 * The controls under `root` that the keyboard never reached. A control is one by its element or
 * role, or because a React handler hears it clicked, so a clickable `div` counts.
 */
const unreached = (root: Element) =>
  [root, ...root.querySelectorAll<HTMLElement>("*")]
    .filter((element) => {
      // shortcut: reads React's private key. If React renames it, a clickable element with no
      // control element or role goes unnoticed; check this when upgrading React.
      const props = Object.entries(element).find(([key]) =>
        key.startsWith("__reactProps$"),
      )?.[1] as Record<string, unknown> | undefined;
      return (
        !(element as HTMLElement).dataset.reached &&
        element.checkVisibility() &&
        // These two only hear the clicks of what they hold.
        !element.matches(".mac-popover, [role=menu]") &&
        (element.matches(
          'a[href], button, input, select, textarea, summary, [contenteditable], [tabindex]:not([tabindex="-1"]), [role=button], [role=link], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=tab]',
        ) ||
          !!(props?.onClick ?? props?.onPointerDown ?? props?.onMouseDown))
      );
    })
    .map((element) => element.outerHTML.slice(0, 200));

/** What Chromium tells assistive technology of the focused control, or null once all were visited. */
async function focusedControl(cdp: CDPSession) {
  const { result } = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const focused = document.activeElement;
      if (focused === document.body || focused.dataset.reached) return null;
      focused.dataset.reached = "yes";
      return focused;
    })()`,
  });
  if (!result.objectId) return null;
  const node = (
    await cdp.send("Accessibility.getPartialAXTree", {
      objectId: result.objectId,
      fetchRelatives: false,
    })
  ).nodes[0];
  assert.ok(node && !node.ignored, "a focused control is hidden from AT");
  const source = node.name?.sources?.find((s) => s.value && !s.superseded);
  // A placeholder or tooltip is only what Chromium falls back to when a name is missing.
  const named =
    source?.type !== "placeholder" && source?.attribute !== "title"
      ? String(node.name?.value ?? "")
      : "";
  const description = node.description?.value;
  return `${node.role?.value} "${named}"${description ? `: ${description}` : ""}`;
}

/**
 * The controls a keyboard visits, in order, each as assistive technology hears it. Fails when a
 * control under `root` is not among them.
 */
async function walk(
  page: Page,
  cdp: CDPSession,
  key: "Tab" | "ArrowDown",
  root = "body",
) {
  const visited: string[] = [];
  const visit = async () => {
    const control = await focusedControl(cdp);
    if (control) visited.push(control);
    return control;
  };
  // A menu opens on its first item; Tab starts from the page.
  if (key === "Tab") {
    await page.locator(".popover-page").focus();
    await page.keyboard.press(key);
  }
  while (await visit()) {
    // Tab enters a group of radio buttons once; the arrow keys reach the rest of it.
    if (
      await page.evaluate(() => document.activeElement?.matches("[type=radio]"))
    ) {
      do await page.keyboard.press("ArrowDown");
      while (await visit());
    }
    await page.keyboard.press(key);
  }
  const missed = await page.locator(root).evaluate(unreached);
  assert.deepEqual(missed, [], "controls the keyboard never reaches");
  await page.evaluate(() => {
    for (const c of document.querySelectorAll<HTMLElement>("[data-reached]"))
      delete c.dataset.reached;
  });
  return visited;
}

const matches = (visited: string[], expected: (string | RegExp)[]) => {
  const shown = `keyboard order:\n${visited.join("\n")}`;
  assert.equal(visited.length, expected.length, shown);
  for (const [at, want] of expected.entries())
    if (typeof want === "string") assert.equal(visited[at], want, shown);
    else assert.match(visited[at]!, want, shown);
};

const tools = [
  'link "Open in thread"',
  'DisclosureTriangle "Snooze decision"',
  'button "Dismiss"',
];

test("every control of a question in the Mac popover has a role and name and is reached by keyboard in order, with the question and its choices exposed", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const facts: Evidence = [
    ...Array.from({ length: 5 }, (_, n) => ({
      kind: "fact" as const,
      label: `Fact ${n + 1}`,
      value: "Yes",
    })),
    { kind: "source", label: "Notes", url: "https://example.com/notes" },
  ];
  const audience = choiceForm.questions[0]!;
  assert.ok(audience.kind === "single-choice");
  // Taking words of one's own puts the message bar under a choice.
  await asked(
    f,
    { version: 1, questions: [{ ...audience, customAllowed: true }] },
    "Who is the guide for?",
    undefined,
    facts,
  );
  await asked(f, wordsForm, "Name the mode");
  await asked(
    f,
    {
      version: 1,
      questions: [
        { ...audience, customAllowed: true },
        { ...audience, id: "also", kind: "multiple-choice" },
      ],
    },
    "Who gets it first?",
  );
  const page = await openPopover(browser, web.origin);
  // Time stops before Today is first read, so the Undo bar stays and no read times out.
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
  await signInPopover(page, web.password);
  const cdp = await page.context().newCDPSession(page);
  const exposed = async (question: string, group?: string) => {
    await page.getByRole("article", { name: question }).waitFor();
    await page.getByRole("heading", { name: question }).waitFor();
    if (group) await page.getByRole("group", { name: group }).waitFor();
  };
  const header = 'link "Open cab"';
  const options = (role: string) => [
    `${role} "Every new member Recommended": Separate owner setup.`,
    `${role} "Team owners": Keep the setup guide.`,
  ];

  // A choice, with others waiting.
  await exposed("Who is the guide for?", "Who is the guide for?");
  await page.locator(".decision-more > summary").press("Enter");
  const ownWords = page.getByRole("textbox", { name: "Your own words" });
  // Send takes the keyboard only once there are words.
  await ownWords.fill("Dusk");
  matches(await walk(page, cdp, "Tab"), [
    header,
    ...tools,
    /^DisclosureTriangle ".*more/,
    /^link "Notes/,
    ...options("button"),
    'textbox "Your own words"',
    'button "Send"',
    /^link ".*Name the mode/,
    /^link ".*Who gets it first\?/,
  ]);

  // The menu it opens.
  await page.locator("[data-snooze] summary").press("Enter");
  await page.getByRole("menu", { name: "Snooze until" }).waitFor();
  await page.locator("[role=menuitem]:focus").waitFor();
  const items = await walk(
    page,
    cdp,
    "ArrowDown",
    ".action-menu[open] .menu-panel",
  );
  assert.ok(items.length > 1);
  for (const item of items) assert.match(item, /^menuitem ".+"/);
  await page.keyboard.press("Escape");

  // Answered, with the Undo bar, on a question that asks for words.
  // A key answers only while the bar is empty.
  await ownWords.fill("");
  await page.locator(".popover-page").focus();
  await page.keyboard.press("1");
  await exposed("Name the mode");
  await page.getByRole("textbox", { name: "Name the mode" }).fill("Dusk");
  matches(await walk(page, cdp, "Tab"), [
    header,
    ...tools,
    'textbox "Name the mode"',
    'button "Send"',
    /^link ".*Who gets it first\?/,
    'button "Undo"',
  ]);

  // A form of radio buttons and checkboxes.
  await page.getByRole("link", { name: /Who gets it first/ }).press("Enter");
  await exposed("Who gets it first?", "Who gets it first?");
  await page
    .getByRole("group", { name: "Choose the guide's audience" })
    .waitFor();
  matches(await walk(page, cdp, "Tab"), [
    header,
    ...tools,
    ...options("radio"),
    'textbox "Your own words"',
    ...options("checkbox"),
    'button "Answer"',
    /^link ".*Name the mode/,
    'button "Undo"',
  ]);
});
