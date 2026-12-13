import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Browser, Locator, Page } from "playwright";
import {
  browserTest as test,
  createFixture,
  type Fixture,
  signIn,
  until,
} from "./fixtures.js";

const desktop = { width: 1366, height: 800 };
const narrow = { width: 390, height: 844 };

/** A signed-in page at `path` and `viewport` on a fixture holding `titles`' threads, oldest first. */
async function workspace(
  t: TestContext,
  browser: Browser,
  viewport: { width: number; height: number },
  titles: string[],
  path = "/threads",
) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const ids: string[] = [];
  for (const title of titles) ids.push(await start(f, title));
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(5000);
  await signIn(page, web, path);
  return { f, web, page, ids, list: threadList(page) };
}

/** Starts a thread whose first line is `title`, and waits for its turn to start. */
async function start(f: Fixture, title: string, body = "") {
  const turn = f.runtime.turns + 1;
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: body ? `${title}\n${body}` : title },
      f.service.access(),
    )
  ).response;
  await until(() => f.runtime.turns === turn);
  return thread.id;
}

const threadList = (page: Page) =>
  page.getByRole("navigation", { name: "Threads" });
const composer = (page: Page) =>
  page.getByRole("region", { name: "Follow up" }).getByLabel("Message");
const reading = (page: Page) => page.locator(".thread-workspace-reading");
const focused = (locator: Locator) =>
  locator.evaluate((element) => element === document.activeElement);
const heading = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });

/** Ends the browser's session on the server, as a restart or expiry would. */
async function endSession(page: Page) {
  await page.evaluate(async () => {
    const session = (await (await fetch("/api/session")).json()) as {
      csrfToken: string;
    };
    await fetch("/api/logout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": session.csrfToken,
      },
      body: "{}",
    });
  });
}

test("the thread list searches, opens threads from the keyboard and names its rows and pins", async (t, browser) => {
  const { page, list, ids } = await workspace(t, browser, desktop, [
    "Find a hotel in Lisbon",
    "Book the dentist",
    "Check the train times",
  ]);
  const [hotel, dentist] = ids;
  const recent = list.getByRole("list", { name: "Recent" });
  await recent.getByRole("link", { name: "Book the dentist" }).waitFor();
  assert.deepEqual(await recent.getByRole("link").allTextContents(), [
    "Check the train times",
    "Book the dentist",
    "Find a hotel in Lisbon",
  ]);
  await list
    .getByRole("button", { name: "Pin Book the dentist", exact: true })
    .waitFor();
  await page.getByText("Choose a thread to read it here.").waitFor();

  // `/` focuses search; typing narrows the list to what matches.
  await page.keyboard.press("/");
  const search = list.getByRole("searchbox", { name: "Search threads" });
  assert.ok(await focused(search));
  await page.keyboard.type("DENTIST");
  const results = list.getByRole("list", { name: "Results" });
  const found = results.getByRole("link", { name: "Book the dentist" });
  await found.waitFor();
  assert.equal(await results.getByRole("listitem").count(), 1);

  // ArrowDown reaches the result, with a visible focus outline; Enter opens it beside the list.
  await page.keyboard.press("ArrowDown");
  assert.ok(await focused(found));
  const outline = await found.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.outlineStyle, Number.parseFloat(style.outlineWidth)];
  });
  assert.equal(outline[0], "solid");
  assert.ok(Number(outline[1]) >= 2);
  await page.keyboard.press("Enter");
  await heading(page, "Book the dentist").waitFor();
  assert.match(page.url(), new RegExp(`/threads/${dentist}$`));
  assert.equal(await found.getAttribute("aria-current"), "page");
  assert.ok(await list.isVisible());

  // Escape clears search and returns to the selected row; the arrow keys move between rows.
  await search.focus();
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");
  const selected = recent.getByRole("link", { name: "Book the dentist" });
  await until(() => focused(selected));
  await page.keyboard.press("ArrowDown");
  assert.ok(
    await focused(recent.getByRole("link", { name: "Find a hotel in Lisbon" })),
  );
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  assert.ok(
    await focused(recent.getByRole("link", { name: "Check the train times" })),
  );

  // `/` types as usual in a text field.
  await composer(page).fill("Mornings");
  await composer(page).press("/");
  assert.equal(await composer(page).inputValue(), "Mornings/");
  assert.ok(await focused(composer(page)));

  // A pin moves the row under Pinned and survives a reload.
  const pin = list.getByRole("button", {
    name: "Pin Find a hotel in Lisbon",
    exact: true,
  });
  assert.equal(await pin.getAttribute("aria-pressed"), "false");
  await pin.click();
  const pinned = list.getByRole("list", { name: "Pinned" });
  await pinned.getByRole("link", { name: "Find a hotel in Lisbon" }).waitFor();
  await page.reload();
  await pinned.getByRole("link", { name: "Find a hotel in Lisbon" }).waitFor();
  assert.equal(await pinned.getByRole("listitem").count(), 1);
  assert.equal(await recent.getByRole("listitem").count(), 2);
  const unpin = list.getByRole("button", {
    name: "Unpin Find a hotel in Lisbon",
    exact: true,
  });
  assert.equal(await unpin.getAttribute("aria-pressed"), "true");
  await unpin.click();
  await pinned.waitFor({ state: "detached" });
  await recent.getByRole("link", { name: "Find a hotel in Lisbon" }).waitFor();
  assert.ok(hotel);
});

test("the thread list collapses, stays collapsed across a reload and is shown again from the same control", async (t, browser) => {
  const { page, list } = await workspace(t, browser, desktop, [
    "Renew the passport",
  ]);
  await list.getByRole("link", { name: "Renew the passport" }).click();
  await heading(page, "Renew the passport").waitFor();
  const collapse = page.getByRole("button", { name: "Collapse thread list" });
  assert.equal(await collapse.getAttribute("aria-expanded"), "true");
  const controls = await collapse.getAttribute("aria-controls");
  assert.ok(controls);
  assert.equal(
    await page.locator(`[id="${controls}"]`).evaluate((e) => e.tagName),
    "ASIDE",
  );
  await collapse.click();
  await list.waitFor({ state: "detached" });
  const show = page.getByRole("button", { name: "Show thread list" });
  assert.equal(await show.getAttribute("aria-expanded"), "false");
  assert.ok(await focused(show));

  await page.reload();
  await heading(page, "Renew the passport").waitFor();
  await show.waitFor();
  assert.equal(await list.count(), 0);
  await show.focus();
  await page.keyboard.press("Enter");
  await list.getByRole("link", { name: "Renew the passport" }).waitFor();
  assert.ok(await focused(collapse));
  assert.equal(await collapse.getAttribute("aria-expanded"), "true");
});

test("on a narrow screen the list and a thread show one at a time, and Back returns to the row it left", async (t, browser) => {
  const titles = Array.from(
    { length: 40 },
    (_, i) => `Errand ${String(i).padStart(2, "0")}`,
  );
  const { page, list } = await workspace(t, browser, narrow, titles);
  const rows = list.locator("a[data-thread-row]");
  await rows.nth(39).waitFor();
  assert.equal(await rows.count(), 40);
  assert.equal(await reading(page).isVisible(), false);
  assert.equal(
    await page.getByRole("button", { name: "Collapse thread list" }).count(),
    0,
  );

  const target = rows.nth(29);
  const title = (await target.textContent()) ?? "";
  const id = await target.getAttribute("data-thread-row");
  await target.scrollIntoViewIfNeeded();
  const offset = await page.evaluate(() => window.scrollY);
  assert.ok(offset > 0);
  await target.click();
  await heading(page, title).waitFor();
  assert.equal(await list.isVisible(), false);

  await page.getByRole("link", { name: "Back to threads" }).click();
  await list.waitFor();
  await until(
    async () => (await page.evaluate(() => window.scrollY)) === offset,
  );
  assert.equal(
    await page.evaluate(
      () => (document.activeElement as HTMLElement | null)?.dataset.threadRow,
    ),
    id,
  );
});

test("each thread keeps its draft and reading position while switching, polling and signing in again", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const lines = Array.from({ length: 120 }, (_, i) => `Detail ${i}`).join("\n");
  const a = await start(f, "Plan the move", lines);
  const b = await start(f, "Book the dentist");
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${a}`);
  const list = threadList(page);
  const open = async (name: string) => {
    await list.getByRole("link", { name, exact: true }).click();
    await heading(page, name).waitFor();
  };
  await heading(page, "Plan the move").waitFor();

  // Drafts belong to their thread across switching.
  await composer(page).fill("Pack the books first");
  await open("Book the dentist");
  assert.equal(await composer(page).inputValue(), "");
  await composer(page).fill("Any Tuesday");
  await open("Plan the move");
  assert.equal(await composer(page).inputValue(), "Pack the books first");

  // A reply arriving while typing keeps the text, the caret and the place.
  await composer(page).click();
  await composer(page).evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(4, 4),
  );
  await reading(page).evaluate((element) => {
    element.scrollTop = 600;
  });
  const top = await reading(page).evaluate((element) => element.scrollTop);
  assert.ok(top > 0);
  f.runtime.reply(1, "The van is booked for Friday.");
  await page.getByText("The van is booked for Friday.").waitFor();
  assert.ok(await focused(composer(page)));
  assert.equal(await composer(page).inputValue(), "Pack the books first");
  assert.equal(
    await composer(page).evaluate(
      (element: HTMLTextAreaElement) => element.selectionStart,
    ),
    4,
  );
  assert.ok(
    (await reading(page).evaluate((element) => element.scrollTop)) >= top,
  );

  // The reading position comes back with the thread.
  const kept = await reading(page).evaluate((element) => element.scrollTop);
  await open("Book the dentist");
  assert.equal(await composer(page).inputValue(), "Any Tuesday");
  await open("Plan the move");
  await until(
    async () =>
      Math.abs(
        (await reading(page).evaluate((element) => element.scrollTop)) - kept,
      ) <= 1,
  );

  // Signing in again after the session ended keeps the selection and both drafts.
  await endSession(page);
  await page.getByText("Your session ended.").waitFor({ timeout: 15_000 });
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await heading(page, "Plan the move").waitFor();
  assert.match(page.url(), new RegExp(`/threads/${a}$`));
  assert.equal(await composer(page).inputValue(), "Pack the books first");

  // A send from A answered after switching to B lands in A only and leaves B open.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/api/assistant/v1/threads/${a}/messages`, async (r) => {
    await held;
    await r.continue();
  });
  await page
    .getByRole("region", { name: "Follow up" })
    .getByRole("button", { name: "Send" })
    .click();
  await open("Book the dentist");
  const answered = page.waitForResponse(`**/threads/${a}/messages`);
  release();
  await answered;
  await until(() => f.runtime.turns === 3);
  const texts = (threadId: string) =>
    (
      f.db
        .prepare(
          "SELECT text FROM messages WHERE threadId = ? AND author = 'operator' ORDER BY sequence",
        )
        .all(threadId) as { text: string }[]
    ).map((row) => row.text);
  assert.deepEqual(texts(a).slice(1), ["Pack the books first"]);
  assert.deepEqual(texts(b), ["Book the dentist"]);
  await page.waitForTimeout(300);
  assert.match(page.url(), new RegExp(`/threads/${b}$`));
  assert.equal(await composer(page).inputValue(), "Any Tuesday");

  // A list refresh that renames or drops the selected thread keeps it open with its draft.
  f.db
    .prepare(
      "UPDATE messages SET text = ? WHERE threadId = ? AND author = 'operator'",
    )
    .run("Book the dentist and the optician", b);
  await list
    .getByRole("link", { name: "Book the dentist and the optician" })
    .waitFor({ timeout: 10_000 });
  await f.service.assistant.threadCommand(
    b,
    "archive",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  await list
    .getByRole("link", { name: "Book the dentist and the optician" })
    .waitFor({ state: "detached", timeout: 10_000 });
  assert.match(page.url(), new RegExp(`/threads/${b}$`));
  assert.equal(await composer(page).inputValue(), "Any Tuesday");
});

test("on a narrow screen each thread keeps its draft and reading position through Back and a new sign-in", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const lines = Array.from({ length: 120 }, (_, i) => `Detail ${i}`).join("\n");
  const a = await start(f, "Plan the move", lines);
  await start(f, "Book the dentist");
  const page = await browser.newPage({ viewport: narrow });
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/threads");
  const list = threadList(page);
  const open = async (name: string) => {
    await list.getByRole("link", { name, exact: true }).click();
    await heading(page, name).waitFor();
  };
  const back = () =>
    page.getByRole("link", { name: "Back to threads" }).click();

  await open("Plan the move");
  await composer(page).fill("Pack the books first");
  await page.evaluate(() => window.scrollTo(0, 900));
  await until(async () => (await page.evaluate(() => window.scrollY)) === 900);
  // The position is saved as the page scrolls.
  await page.waitForTimeout(100);
  await back();
  await open("Book the dentist");
  assert.equal(await composer(page).inputValue(), "");
  await composer(page).fill("Any Tuesday");
  await back();
  await open("Plan the move");
  assert.equal(await composer(page).inputValue(), "Pack the books first");
  await until(async () => (await page.evaluate(() => window.scrollY)) === 900);

  await endSession(page);
  await page.getByText("Your session ended.").waitFor({ timeout: 15_000 });
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await heading(page, "Plan the move").waitFor();
  assert.match(page.url(), new RegExp(`/threads/${a}$`));
  assert.equal(await composer(page).inputValue(), "Pack the books first");
  await back();
  await open("Book the dentist");
  assert.equal(await composer(page).inputValue(), "Any Tuesday");
});
