import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Browser, Page } from "playwright";
import type { QuestionForm } from "../server/questions.js";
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
) {
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const { response } = await f.service.assistant.askFromOutside(
    credential.id,
    {
      commandId: randomUUID(),
      form: { ...form, questions: [{ ...form.questions[0]!, label }] },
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
const tell = (page: Page, type: "shown" | "hidden") =>
  page.evaluate(
    (type) =>
      window.dispatchEvent(
        new CustomEvent("cab-mac", { detail: { v: 1, type } }),
      ),
    type,
  );
const focusedId = (page: Page) =>
  page.evaluate(() => document.activeElement?.id ?? "");

/** The popover page as the Mac app opens it, not yet signed in. */
async function openPopover(browser: Browser, origin: string) {
  const page = await browser.newPage({ viewport: { width: 380, height: 640 } });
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
  await page.goto(`${origin}/today?app=mac&view=popover`);
  await page.getByLabel("Password").waitFor();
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
