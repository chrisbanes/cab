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

/** Ends the browser's session on the server, as expiry or Sign out everywhere would. */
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
  // Icon buttons draw one small size; keyboard focus outlines them.
  const pin = list.getByRole("button", { name: "Pin Renew the passport" });
  const pinBox = await pin.boundingBox();
  const collapseBox = await collapse.boundingBox();
  assert.ok(pinBox && collapseBox && pinBox.width <= 28 && pinBox.height <= 28);
  assert.deepEqual(
    [pinBox.width, pinBox.height],
    [collapseBox.width, collapseBox.height],
  );
  await list.getByRole("link", { name: "Renew the passport" }).focus();
  await page.keyboard.press("Tab");
  assert.ok(await focused(pin));
  assert.equal(
    await pin.evaluate((e) => {
      const style = getComputedStyle(e);
      return `${style.outlineStyle} ${style.outlineWidth}`;
    }),
    "solid 2px",
  );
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
  // Search is at least 44px tall to touch, and pins 44px square though they draw small.
  for (const control of [
    list.getByRole("searchbox", { name: "Search threads" }),
    list.getByRole("button", { name: `Pin ${title}`, exact: true }),
  ]) {
    const box = await control.boundingBox();
    assert.ok(box && box.height >= 44 && box.width >= 44);
  }
  // Opened from the keyboard, the thread takes focus from the list it hides.
  await target.focus();
  await page.keyboard.press("Enter");
  await heading(page, title).waitFor();
  assert.equal(await list.isVisible(), false);
  await until(() => focused(heading(page, title)));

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

test("between the stacked nav and narrow widths, the workspace fills the window under the nav", async (t, browser) => {
  const titles = Array.from(
    { length: 40 },
    (_, i) => `Errand ${String(i).padStart(2, "0")}`,
  );
  const { f, page, list } = await workspace(
    t,
    browser,
    { width: 700, height: 800 },
    titles,
  );
  const long = "A long thread";
  await start(f, long, "A line to read.\n\n".repeat(200));
  await page.reload();
  await list.getByRole("link", { name: long }).waitFor();
  const nav = page.getByRole("navigation", { name: "Main" });
  const fills = async () => {
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollHeight),
      800,
    );
    const top = await nav.boundingBox();
    const pane = await reading(page).boundingBox();
    assert.ok(top && pane && top.y + top.height <= pane.y);
    assert.ok(await list.isVisible());
    assert.ok(await reading(page).isVisible());
  };
  await fills();

  await list.getByRole("link", { name: long }).click();
  await heading(page, long).waitFor();
  assert.match(page.url(), /\/threads\/[^/]+$/);
  await fills();
});

/**
 * The place-kept journey at `viewport`: drafts, a reply while typing, reading position, a new
 * sign-in, a send answered after switching, and a list refresh that renames or drops the
 * selected thread. A narrow screen switches threads through Back.
 */
async function placeKept(
  t: TestContext,
  browser: Browser,
  viewport: { width: number; height: number },
) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const lines = Array.from({ length: 120 }, (_, i) => `Detail ${i}`).join("\n");
  const a = await start(f, "Plan the move", lines);
  const b = await start(f, "Book the dentist");
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/threads");
  const list = threadList(page);
  const isNarrow = viewport === narrow;
  const scrolled = () =>
    isNarrow
      ? page.evaluate(() => window.scrollY)
      : reading(page).evaluate((element) => element.scrollTop);
  const scroll = (top: number) =>
    isNarrow
      ? page.evaluate((y) => window.scrollTo(0, y), top)
      : reading(page).evaluate((element, y) => {
          element.scrollTop = y;
        }, top);
  const near = async (top: number) =>
    until(async () => Math.abs((await scrolled()) - top) <= 1);
  let reading_ = false;
  const open = async (name: string) => {
    if (isNarrow && reading_)
      await page.getByRole("link", { name: "Back to threads" }).click();
    await list.getByRole("link", { name, exact: true }).click();
    await heading(page, name).waitFor();
    reading_ = true;
  };
  // Two frames, so a scroll the caret causes has happened.
  const settled = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  // The position saved for `threadId` once scrolling settles.
  const saved = async (threadId: string) => {
    await settled();
    const top = await scrolled();
    await until(
      async () =>
        (await page.evaluate(
          (key) => sessionStorage.getItem(key),
          `cab.assistant.reading.v1:${threadId}`,
        )) === String(Math.round(top)),
    );
    return top;
  };
  const caret = () =>
    composer(page).evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]);

  // Drafts belong to their thread across switching.
  await open("Plan the move");
  await composer(page).fill("Pack the books first");
  await open("Book the dentist");
  assert.equal(await composer(page).inputValue(), "");
  await composer(page).fill("Any Tuesday");
  await open("Plan the move");
  assert.equal(await composer(page).inputValue(), "Pack the books first");

  // A reply arriving while typing keeps the text, the caret and the place.
  await composer(page).evaluate((element: HTMLTextAreaElement) => {
    element.focus({ preventScroll: true });
    element.setSelectionRange(4, 4);
  });
  await scroll(600);
  await near(600);
  f.runtime.reply(1, "The van is booked for Friday.");
  await page.getByText("The van is booked for Friday.").waitFor();
  assert.ok(await focused(composer(page)));
  assert.equal(await composer(page).inputValue(), "Pack the books first");
  assert.deepEqual(await caret(), [4, 4]);
  assert.ok((await scrolled()) >= 599);

  // The reading position comes back with the thread. It leaves the composer's foot at the fold,
  // so typing there grows the composer past it.
  const foot = await composer(page).boundingBox();
  assert.ok(foot);
  const place = Math.round(
    (await scrolled()) + foot.y + foot.height - viewport.height + 8,
  );
  await scroll(place);
  await near(place);
  // The position is saved as the page scrolls.
  await saved(a);
  // The Back link is at the top, so clicking it scrolls there first and, if a frame renders
  // before the click, saves the top as the place. Browser Back leaves without scrolling.
  if (isNarrow) {
    await page.goBack();
    reading_ = false;
  }
  await open("Book the dentist");
  assert.equal(await composer(page).inputValue(), "Any Tuesday");
  await open("Plan the move");
  await near(place);

  // Signing in again after the session ended keeps the selection, the draft with its caret
  // and focus, and the place in the thread.
  await composer(page).evaluate((element: HTMLTextAreaElement) => {
    element.focus({ preventScroll: true });
    element.setSelectionRange(4, 7);
  });
  const before = await saved(a);
  await endSession(page);
  await page.getByText("Your session ended.").waitFor({ timeout: 15_000 });
  // The header's alerts bell fills in above the thread only after the place is restored.
  let showAlerts = () => {};
  const alertsHeld = new Promise<void>((resolve) => {
    showAlerts = resolve;
  });
  await page.route("**/api/assistant/v1/push/key", async (r) => {
    await alertsHeld;
    await r.continue();
  });
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await heading(page, "Plan the move").waitFor();
  assert.match(page.url(), new RegExp(`/threads/${a}$`));
  assert.equal(await composer(page).inputValue(), "Pack the books first");
  await until(() => focused(composer(page)));
  assert.deepEqual(await caret(), [4, 7]);
  await near(before);
  const keyRead = page.waitForResponse("**/api/assistant/v1/push/key");
  showAlerts();
  await keyRead;
  await near(before);
  // On a narrow screen, typing after the place is restored keeps the growing composer in view,
  // its caret line by line.
  if (isNarrow) {
    // Filled to its least height, so each new line grows it.
    await composer(page).fill(`Pack the books first${"\n".repeat(4)}`);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Enter");
      await settled();
      const box = await composer(page).boundingBox();
      assert.ok(box && box.y + box.height <= viewport.height);
    }
    await composer(page).fill("Pack the books first");
  }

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

  // A list refresh that renames or drops the selected thread keeps it open with its draft. On a
  // narrow screen the list is hidden meanwhile, so its row is found by its thread.
  const row = page.locator(`a[data-thread-row="${b}"]`);
  f.db
    .prepare(
      "UPDATE messages SET text = ? WHERE threadId = ? AND author = 'operator'",
    )
    .run("Book the dentist and the optician", b);
  await until(
    async () =>
      (await row.textContent()) === "Book the dentist and the optician",
    10_000,
  );
  await f.service.assistant.threadCommand(
    b,
    "archive",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  await until(async () => (await row.count()) === 0, 10_000);
  assert.match(page.url(), new RegExp(`/threads/${b}$`));
  assert.equal(await composer(page).inputValue(), "Any Tuesday");
}

test("each thread keeps its draft and place while switching, polling and signing in again", (t, browser) =>
  placeKept(t, browser, desktop));

test("on a narrow screen each thread keeps its draft and place through Back, polling and signing in again", (t, browser) =>
  placeKept(t, browser, narrow));

test("a thread keeps saving its reading position after the window crosses the narrow width", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const lines = Array.from({ length: 200 }, (_, i) => `Detail ${i}`).join("\n");
  const a = await start(f, "Plan the move", lines);
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${a}`);
  await heading(page, "Plan the move").waitFor();
  await page.getByText("Detail 199").waitFor();
  await page.setViewportSize(narrow);
  await page.getByRole("link", { name: "Back to threads" }).waitFor();
  await page.setViewportSize(desktop);
  await page.getByRole("button", { name: "Collapse thread list" }).waitFor();
  await reading(page).evaluate((element) => {
    element.scrollTop = 1400;
  });
  await until(
    async () =>
      (await page.evaluate(
        (key) => sessionStorage.getItem(key),
        `cab.assistant.reading.v1:${a}`,
      )) === "1400",
  );
});

test("search results reread with the list, so a thread that comes to match appears", async (t, browser) => {
  const { f, list, ids } = await workspace(t, browser, desktop, [
    "Find a hotel in Lisbon",
    "Book the dentist",
  ]);
  await list.getByRole("link", { name: "Book the dentist" }).waitFor();
  await list.getByRole("searchbox", { name: "Search threads" }).fill("dentist");
  const results = list.getByRole("list", { name: "Results" });
  await results.getByRole("link", { name: "Book the dentist" }).waitFor();
  assert.equal(await results.getByRole("listitem").count(), 1);
  f.db
    .prepare(
      "UPDATE messages SET text = ? WHERE threadId = ? AND author = 'operator'",
    )
    .run("Find a hotel near the dentist", ids[0]!);
  await results
    .getByRole("link", { name: "Find a hotel near the dentist" })
    .waitFor({ timeout: 10_000 });
  assert.equal(await results.getByRole("listitem").count(), 2);
});

/** Ends the session and waits for a poll to find it ended. */
async function expire(page: Page) {
  await endSession(page);
  await page.getByText("Your session ended.").waitFor({ timeout: 15_000 });
}

async function signInAgain(page: Page, web: { password: string }) {
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** A signed-in desktop page on one long thread, its turn left running unless `settled`. */
async function longThread(t: TestContext, browser: Browser, settled: boolean) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const lines = Array.from({ length: 120 }, (_, i) => `Detail ${i}`).join("\n");
  const a = await start(f, "Plan the move", lines);
  if (settled) f.runtime.reply(1, "The van is booked for Friday.");
  // A context of its own, so another tab can share its cookies.
  const context = await browser.newContext({ viewport: desktop });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${a}`);
  await heading(page, "Plan the move").waitFor();
  if (settled) await page.getByText("The van is booked for Friday.").waitFor();
  return { f, web, page, a };
}

for (const settled of [false, true])
  test(`a new sign-in keeps the caret, focus and reading position on a ${settled ? "settled" : "polling"} thread`, async (t, browser) => {
    const { web, page, a } = await longThread(t, browser, settled);
    await composer(page).fill("Pack the books first");
    await composer(page).evaluate((element: HTMLTextAreaElement) => {
      element.focus({ preventScroll: true });
      element.setSelectionRange(4, 7);
    });
    await reading(page).evaluate((element) => {
      element.scrollTop = 700;
    });
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    const top = await reading(page).evaluate((element) => element.scrollTop);
    await until(
      async () =>
        (await page.evaluate(
          (key) => sessionStorage.getItem(key),
          `cab.assistant.reading.v1:${a}`,
        )) === String(Math.round(top)),
    );
    await expire(page);
    await signInAgain(page, web);
    await heading(page, "Plan the move").waitFor();
    await until(() => focused(composer(page)));
    assert.equal(await composer(page).inputValue(), "Pack the books first");
    assert.deepEqual(
      await composer(page).evaluate((element: HTMLTextAreaElement) => [
        element.selectionStart,
        element.selectionEnd,
      ]),
      [4, 7],
    );
    await until(
      async () =>
        Math.abs(
          (await reading(page).evaluate((element) => element.scrollTop)) - top,
        ) <= 1,
    );
  });

test("a second expiry is handled like the first, and the thread works after each new sign-in", async (t, browser) => {
  const { f, web, page, a } = await longThread(t, browser, false);
  await composer(page).fill("Pack the books first");
  for (let round = 0; round < 2; round++) {
    await expire(page);
    await signInAgain(page, web);
    await heading(page, "Plan the move").waitFor();
    assert.equal(await composer(page).inputValue(), "Pack the books first");
  }
  await page
    .getByRole("region", { name: "Follow up" })
    .getByRole("button", { name: "Send" })
    .click();
  await until(() => f.runtime.turns === 2);
  assert.equal(
    (
      f.db
        .prepare(
          "SELECT count(*) AS n FROM messages WHERE threadId = ? AND author = 'operator'",
        )
        .get(a) as { n: number }
    ).n,
    2,
  );
});

test("a session found signed in again by another tab resumes this tab's thread in a new sign-in", async (t, browser) => {
  const { f, web, page, a } = await longThread(t, browser, false);
  await composer(page).fill("Pack the books first");
  // This tab's lookup after the 401 waits until another tab has signed in.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let looked = false;
  await endSession(page);
  await page.route("**/api/session", async (route) => {
    looked = true;
    await held;
    await route.continue();
  });
  await until(() => looked, 15_000);
  const other = await page.context().newPage();
  await signIn(other, web, "/today");
  release();
  await heading(page, "Plan the move").waitFor();
  assert.equal(await composer(page).inputValue(), "Pack the books first");
  await page.unroute("**/api/session");
  // The new sign-in's token sends, and a later expiry is noticed again.
  await page
    .getByRole("region", { name: "Follow up" })
    .getByRole("button", { name: "Send" })
    .click();
  await until(() => f.runtime.turns === 2);
  await until(async () => (await composer(page).inputValue()) === "");
  await other.close();
  await expire(page);
  assert.ok(a);
});

test("a settled thread is read again in a new sign-in, showing what an exclusion now hides", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const a = await start(f, "Set the alarm");
  f.runtime.reply(1, "The alarm code is 7731-quartz.");
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${a}`);
  await page.getByText("The alarm code is 7731-quartz.").waitFor();
  await expire(page);
  await f.secret("7731-quartz");
  await signInAgain(page, web);
  await page.getByText("The alarm code is [redacted].").waitFor();
  assert.equal(await page.getByText("7731-quartz").count(), 0);
});

test("a thread read sent before the session ended never replaces what the new sign-in read", async (t, browser) => {
  const { f, web, page, a } = await longThread(t, browser, false);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding: (() => void) | null = null;
  const caught = new Promise<void>((resolve) => {
    holding = resolve;
  });
  let first = true;
  await page.route(`**/api/assistant/v1/threads/${a}`, async (route) => {
    if (!first) return route.continue();
    first = false;
    // Read now, answered only after the new sign-in.
    const response = await route.fetch();
    holding?.();
    await held;
    await route.fulfill({ response }).catch(() => undefined);
  });
  await caught;
  f.db
    .prepare(
      "UPDATE messages SET text = ? WHERE threadId = ? AND author = 'operator'",
    )
    .run("Plan the big move", a);
  await expire(page);
  await signInAgain(page, web);
  await heading(page, "Plan the big move").waitFor();
  release();
  // The held read had time to land if it could.
  await page.waitForTimeout(500);
  assert.equal(await heading(page, "Plan the big move").count(), 1);
  assert.equal(await heading(page, "Plan the move").count(), 0);
});

test("a session that ends with the Automations dialog open closes it under sign-in", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const home = await start(f, "Watch supplier prices");
  const { watch } = (
    await f.service.watches.create(
      {
        commandId: randomUUID(),
        homeThreadId: home,
        instruction: "Check supplier prices",
        intervalMinutes: 60,
      },
      f.service.access(),
      () => {},
    )
  ).response;
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/automations/${watch.id}`);
  await page.getByRole("button", { name: "Remove watch" }).click();
  await page.locator("dialog[open]").waitFor();
  await expire(page);
  // Signed out, only a thread workspace would stay: the watch page and its dialog are gone.
  assert.equal(await page.locator("dialog").count(), 0);
  assert.equal(await page.locator("main.page").count(), 0);
  assert.equal(await page.locator('nav[aria-label="Main"]').count(), 0);
  await page.getByLabel("Password").waitFor();
  await signInAgain(page, web);
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 0);
});

test("a search that takes longer than a poll still completes", async (t, browser) => {
  const { page, list } = await workspace(t, browser, desktop, [
    "Book the dentist",
  ]);
  await page.route("**/api/assistant/v1/search?*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    await route.continue().catch(() => undefined);
  });
  await list.getByRole("searchbox", { name: "Search threads" }).fill("dentist");
  await list
    .getByRole("list", { name: "Results" })
    .getByRole("link", { name: "Book the dentist" })
    .waitFor({ timeout: 15_000 });
});

test("pinning an archived search result shows it pinned at once", async (t, browser) => {
  const { f, page, list, ids } = await workspace(t, browser, desktop, [
    "Renew the passport",
  ]);
  await f.service.assistant.threadCommand(
    ids[0]!,
    "archive",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  await list
    .getByRole("searchbox", { name: "Search threads" })
    .fill("passport");
  const results = list.getByRole("list", { name: "Results" });
  await results.getByRole("link", { name: "Renew the passport" }).waitFor();
  // Rereads of the results wait, so only the pin's own answer can show it pinned.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/assistant/v1/search?*", async (route) => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await results
    .getByRole("button", { name: "Pin Renew the passport", exact: true })
    .click();
  const unpin = results.getByRole("button", {
    name: "Unpin Renew the passport",
    exact: true,
  });
  await unpin.waitFor();
  assert.equal(await unpin.getAttribute("aria-pressed"), "true");
  release();
  await page.unroute("**/api/assistant/v1/search?*");
  assert.ok(
    (
      f.db
        .prepare("SELECT pinnedAt FROM threads WHERE id = ?")
        .get(ids[0]!) as { pinnedAt: number | null }
    ).pinnedAt,
  );
});

test("on a narrow screen Back brings a row that moved into view, and goes to search when it is gone", async (t, browser) => {
  const titles = Array.from(
    { length: 40 },
    (_, i) => `Errand ${String(i).padStart(2, "0")}`,
  );
  const { f, page, list } = await workspace(t, browser, narrow, titles);
  const rows = list.locator("a[data-thread-row]");
  await rows.nth(39).waitFor();
  const back = () =>
    page.getByRole("link", { name: "Back to threads" }).click();

  // New activity moves the row to the top while its thread is read.
  const moved = rows.nth(29);
  const movedId = (await moved.getAttribute("data-thread-row")) ?? "";
  await moved.scrollIntoViewIfNeeded();
  await moved.click();
  await page.getByRole("link", { name: "Back to threads" }).waitFor();
  await f.service.assistant.followUp(
    movedId,
    { commandId: randomUUID(), text: "One more thing" },
    f.service.access(),
  );
  const first = page.locator("a[data-thread-row]").first();
  await until(
    async () => (await first.getAttribute("data-thread-row")) === movedId,
    10_000,
  );
  await back();
  await list.waitFor();
  const row = list.locator(`a[data-thread-row="${movedId}"]`);
  await until(() => focused(row));
  const box = await row.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= narrow.height);

  // A row that is gone leaves focus on search.
  const removed = rows.nth(20);
  const removedId = (await removed.getAttribute("data-thread-row")) ?? "";
  await removed.scrollIntoViewIfNeeded();
  await removed.click();
  await page.getByRole("link", { name: "Back to threads" }).waitFor();
  await f.service.assistant.threadCommand(
    removedId,
    "archive",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  await until(
    async () =>
      (await page.locator(`a[data-thread-row="${removedId}"]`).count()) === 0,
    10_000,
  );
  await back();
  await list.waitFor();
  const search = list.getByRole("searchbox", { name: "Search threads" });
  await until(() => focused(search));
  const field = await search.boundingBox();
  // Within a pixel: scrolling into view may leave it a fraction above.
  assert.ok(field && field.y >= -1 && field.y + field.height <= narrow.height);
});

/**
 * Holds the answers to requests for `url`, which the service acts on at once: `took` settles
 * once one was acted on, `release` lets the answers through and `done` settles once one was.
 */
async function holdAnswers(page: Page, url: string) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taken = () => {};
  const took = new Promise<void>((resolve) => {
    taken = resolve;
  });
  let answered = () => {};
  const done = new Promise<void>((resolve) => {
    answered = resolve;
  });
  await page.route(url, async (route) => {
    const response = await route.fetch();
    taken();
    await held;
    await route.fulfill({ response }).catch(() => undefined);
    answered();
  });
  return { took, release, done };
}

/** Counts `selector`'s matches every frame for `ms`, returning each distinct count seen. */
function counts(page: Page, ms: number, selector: string) {
  return page.evaluate(
    ([ms, selector]) =>
      new Promise<number[]>((resolve) => {
        const seen = new Set<number>();
        const started = performance.now();
        const tick = () => {
          seen.add(document.querySelectorAll(selector).length);
          if (performance.now() - started < ms) requestAnimationFrame(tick);
          else resolve([...seen]);
        };
        requestAnimationFrame(tick);
      }),
    [ms, selector] as const,
  );
}

test("a pin that failed names its thread as now shown, and a pin without an answer says so", async (t, browser) => {
  const { f, web, page, list } = await workspace(t, browser, desktop, [
    "Open the vault-7731-quartz door",
  ]);
  const alert = list.getByRole("alert");
  await page.route("**/api/assistant/v1/threads/*/pin", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "unavailable", message: "Failed." },
      }),
    }),
  );
  await list.getByRole("button", { name: /^Pin Open the vault/ }).click();
  await until(
    async () =>
      !!(await alert.textContent())?.includes(
        "Couldn't pin “Open the vault-7731",
      ),
  );
  await expire(page);
  await f.secret("7731-quartz");
  await signInAgain(page, web);
  await until(
    async () =>
      !!(await alert.textContent())?.includes(
        "“Open the vault-[redacted] door”",
      ),
  );
  assert.equal(
    (await page.locator("body").innerText()).includes("7731"),
    false,
  );

  // Offline, neither the pin nor a reread gets through.
  await page.route("**/api/assistant/v1/**", (route) => route.abort());
  await list.getByRole("button", { name: /^Pin Open the vault/ }).click();
  await until(
    async () =>
      !!(await alert.textContent())?.includes("Couldn't confirm whether"),
  );
});

test("a pin refused because the session ended claims nothing, and the new sign-in shows it unpinned", async (t, browser) => {
  const { web, page, list } = await workspace(t, browser, desktop, [
    "Renew the passport",
  ]);
  const pin = list.getByRole("button", {
    name: "Pin Renew the passport",
    exact: true,
  });
  await endSession(page);
  const refused = page.waitForResponse((r) => r.url().endsWith("/pin"));
  await pin.click();
  assert.equal((await refused).status(), 401);
  await page.getByLabel("Password").waitFor();
  await signInAgain(page, web);
  await until(async () => !(await pin.isDisabled()));
  assert.equal(await pin.getAttribute("aria-pressed"), "false");
  assert.equal(await list.getByRole("alert").count(), 0);
});

test("nothing is read while signed out, even after a late answer or going back to another thread", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const b = await start(f, "Book the dentist");
  const a = await start(f, "Plan the move");
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  await signIn(page, web, `/threads/${b}`);
  await heading(page, "Book the dentist").waitFor();
  await threadList(page).getByRole("link", { name: "Plan the move" }).click();
  await heading(page, "Plan the move").waitFor();
  // The service takes a message and a pin now; their answers arrive once signed out.
  const send = await holdAnswers(
    page,
    `**/api/assistant/v1/threads/${a}/messages`,
  );
  const pin = await holdAnswers(page, "**/api/assistant/v1/threads/*/pin");
  await composer(page).fill("Pack the books first");
  await page
    .getByRole("region", { name: "Follow up" })
    .getByRole("button", { name: "Send" })
    .click();
  await threadList(page)
    .getByRole("button", { name: "Pin Plan the move", exact: true })
    .click();
  await Promise.all([send.took, pin.took]);
  await expire(page);
  const seen: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/assistant/"))
      seen.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  send.release();
  pin.release();
  await Promise.all([send.done, pin.done]);
  await page.waitForTimeout(500);
  await page.goBack();
  await until(() => new URL(page.url()).pathname === `/threads/${b}`);
  // Longer than a poll.
  await page.waitForTimeout(6000);
  assert.deepEqual(seen, []);
  await signInAgain(page, web);
  await heading(page, "Book the dentist").waitFor();
  await threadList(page)
    .getByRole("list", { name: "Pinned" })
    .getByRole("link", { name: "Plan the move" })
    .waitFor();
});

test("a send answered after a new sign-in keeps the thread shown and its reading position", async (t, browser) => {
  const { f, web, page, a } = await longThread(t, browser, true);
  const send = await holdAnswers(
    page,
    `**/api/assistant/v1/threads/${a}/messages`,
  );
  await composer(page).fill("Pack the books first");
  await page
    .getByRole("region", { name: "Follow up" })
    .getByRole("button", { name: "Send" })
    .click();
  await send.took;
  await until(() => f.runtime.turns === 2);
  f.runtime.reply(2, "Books packed.");
  await reading(page).evaluate((element) => {
    element.scrollTop = 700;
  });
  const key = `cab.assistant.reading.v1:${a}`;
  const stored = () => page.evaluate((key) => sessionStorage.getItem(key), key);
  await until(async () => (await stored()) === "700");
  await expire(page);
  await signInAgain(page, web);
  await page.getByText("Books packed.").waitFor();
  await until(
    async () =>
      Math.abs((await reading(page).evaluate((e) => e.scrollTop)) - 700) <= 1,
  );
  const shown = counts(page, 1500, ".thread-messages li");
  send.release();
  await send.done;
  assert.equal((await shown).includes(0), false);
  assert.equal(await stored(), "700");
});

test("a pin answered after the query changed leaves the new results shown", async (t, browser) => {
  const { page, list } = await workspace(t, browser, desktop, [
    "Book the dentist",
    "Book the dental hygienist",
  ]);
  const search = list.getByRole("searchbox", { name: "Search threads" });
  const results = list.getByRole("list", { name: "Results" });
  await search.fill("dent");
  await results.getByRole("link", { name: "Book the dentist" }).waitFor();
  const pin = await holdAnswers(page, "**/api/assistant/v1/threads/*/pin");
  await results
    .getByRole("button", { name: "Pin Book the dentist", exact: true })
    .click();
  await search.fill("denti");
  await until(async () => (await results.getByRole("listitem").count()) === 1);
  const shown = counts(page, 1500, "nav.thread-list a[data-thread-row]");
  pin.release();
  await pin.done;
  assert.deepEqual(await shown, [1]);
});

/** Every assistant API call from now on, as its method and path with its query. */
function record(page: Page) {
  const seen: string[] = [];
  page.on("request", (request) => {
    if (!request.url().includes("/api/assistant/")) return;
    const url = new URL(request.url());
    seen.push(`${request.method()} ${url.pathname}${url.search}`);
  });
  return seen;
}

for (const searching of [false, true])
  test(`a pin refused because the session ended reads nothing after it${searching ? ", with a search shown" : ""}`, async (t, browser) => {
    const { page, list, ids } = await workspace(t, browser, desktop, [
      "Renew the passport",
    ]);
    if (searching) {
      await list
        .getByRole("searchbox", { name: "Search threads" })
        .fill("passport");
      await list.getByRole("list", { name: "Results" }).waitFor();
    }
    const pin = list.getByRole("button", {
      name: "Pin Renew the passport",
      exact: true,
    });
    await pin.waitFor();
    // Straight after a poll, so the pin is the first call to meet the ended session.
    await page.waitForResponse((r) => r.url().endsWith("/inbox"));
    await endSession(page);
    const seen = record(page);
    await pin.click();
    await page.getByLabel("Password").waitFor();
    await page.waitForTimeout(1000);
    assert.deepEqual(seen, [`POST /api/assistant/v1/threads/${ids[0]}/pin`]);
  });

test("a query typed as the session ends is searched only once signed in again", async (t, browser) => {
  const { web, page, list } = await workspace(t, browser, desktop, [
    "Book the dentist",
    "Book the dental hygienist",
  ]);
  const search = list.getByRole("searchbox", { name: "Search threads" });
  const results = list.getByRole("list", { name: "Results" });
  await search.fill("dent");
  await results.getByRole("link", { name: "Book the dentist" }).waitFor();
  await endSession(page);
  // The next poll is held, then meets the ended session before the typing is sent.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let caught = () => {};
  const polled = new Promise<void>((resolve) => {
    caught = resolve;
  });
  await page.route("**/api/assistant/v1/**", async (route) => {
    // The change stream reconnecting after sign-out is not the poll; this test measures polling.
    if (new URL(route.request().url()).pathname.endsWith("/events"))
      return route.abort();
    caught();
    await held;
    await route.continue().catch(() => undefined);
  });
  await polled;
  const seen = record(page);
  await search.press("End");
  await search.press("i");
  release();
  await page.getByLabel("Password").waitFor();
  await page.waitForTimeout(1000);
  assert.equal(
    seen.some((call) => call.includes("q=denti")),
    false,
  );
  await signInAgain(page, web);
  await until(() => seen.some((call) => call.includes("q=denti")));
  await results.getByRole("link", { name: "Book the dentist" }).waitFor();
});

test("pinning from the keyboard keeps focus on the pin as its row moves between Recent and Pinned", async (t, browser) => {
  const { list } = await workspace(t, browser, desktop, [
    "Renew the passport",
    "Book the dentist",
  ]);
  const pin = list
    .getByRole("list", { name: "Recent" })
    .getByRole("button", { name: "Pin Renew the passport", exact: true });
  await pin.focus();
  await pin.press("Enter");
  const unpin = list
    .getByRole("list", { name: "Pinned" })
    .getByRole("button", { name: "Unpin Renew the passport", exact: true });
  await unpin.waitFor();
  await until(() => focused(unpin));
  await unpin.press("Enter");
  const pinAgain = list
    .getByRole("list", { name: "Recent" })
    .getByRole("button", { name: "Pin Renew the passport", exact: true });
  await pinAgain.waitFor();
  await until(() => focused(pinAgain));
});

test("pinning with Space or a pointer click keeps focus on the pin as its row moves", async (t, browser) => {
  const { list } = await workspace(t, browser, desktop, [
    "Renew the passport",
    "Book the dentist",
  ]);
  const recent = list.getByRole("list", { name: "Recent" });
  const pinned = list.getByRole("list", { name: "Pinned" });
  // Space, then a pointer click (detail >= 1) as assistive tech sends it.
  const pin = recent.getByRole("button", {
    name: "Pin Renew the passport",
    exact: true,
  });
  await pin.focus();
  await pin.press("Space");
  const unpin = pinned.getByRole("button", {
    name: "Unpin Renew the passport",
    exact: true,
  });
  await unpin.waitFor();
  await until(() => focused(unpin));
  await unpin.click();
  const pinAgain = recent.getByRole("button", {
    name: "Pin Renew the passport",
    exact: true,
  });
  await pinAgain.waitFor();
  await until(() => focused(pinAgain));
});

test("a pin made after another takes focus alone, and never from where the operator went", async (t, browser) => {
  const { page, ids, list } = await workspace(t, browser, desktop, [
    "Renew the passport",
    "Book the dentist",
  ]);
  const recent = list.getByRole("list", { name: "Recent" });
  const pinned = list.getByRole("list", { name: "Pinned" });
  const search = list.getByRole("searchbox", { name: "Search threads" });
  const labels = () =>
    page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  // A moved pin is enabled again only once its reread is in, when the refocus would fire.
  const settled = (pin: Locator) =>
    until(async () => !(await pin.isDisabled()));
  const first = await holdAnswers(page, `**/threads/${ids[0]}/pin`);
  const second = await holdAnswers(page, `**/threads/${ids[1]}/pin`);

  // A pinned from the keyboard, then B by pointer: A settling leaves focus off A's pin.
  const pinA = recent.getByRole("button", {
    name: "Pin Renew the passport",
    exact: true,
  });
  await pinA.focus();
  await pinA.press("Enter");
  await recent
    .getByRole("button", { name: "Pin Book the dentist", exact: true })
    .click();
  await Promise.all([first.took, second.took]);
  first.release();
  await first.done;
  const unpinA = pinned.getByRole("button", {
    name: "Unpin Renew the passport",
    exact: true,
  });
  await unpinA.waitFor();
  await settled(unpinA);
  assert.doesNotMatch((await labels()) ?? "", /passport/);
  second.release();
  const unpinB = pinned.getByRole("button", {
    name: "Unpin Book the dentist",
    exact: true,
  });
  await unpinB.waitFor();
  await until(() => focused(unpinB));

  // A pointer pin held while the operator clicks elsewhere is not pulled back.
  const third = await holdAnswers(page, `**/threads/${ids[1]}/pin`);
  await unpinB.click();
  await third.took;
  await search.click();
  third.release();
  await third.done;
  const repinB = recent.getByRole("button", {
    name: "Pin Book the dentist",
    exact: true,
  });
  await repinB.waitFor();
  await settled(repinB);
  assert.equal(await focused(search), true);

  // The same by Tab.
  const fourth = await holdAnswers(page, `**/threads/${ids[1]}/pin`);
  const pinB = recent.getByRole("button", {
    name: "Pin Book the dentist",
    exact: true,
  });
  await pinB.click();
  await fourth.took;
  await search.focus();
  await page.keyboard.press("Tab");
  // The element itself, since two controls can share a label.
  const tabbed = await page.evaluateHandle(() => document.activeElement);
  assert.equal(
    await tabbed.evaluate((element) => element === document.body),
    false,
  );
  fourth.release();
  await fourth.done;
  const unpinAgainB = pinned.getByRole("button", {
    name: "Unpin Book the dentist",
    exact: true,
  });
  await unpinAgainB.waitFor();
  await settled(unpinAgainB);
  assert.equal(
    await tabbed.evaluate((element) => element === document.activeElement),
    true,
  );
  assert.doesNotMatch((await labels()) ?? "", /dentist/);
});

test("pinning a search result keeps focus on that result's pin", async (t, browser) => {
  const { list } = await workspace(t, browser, desktop, [
    "Renew the passport",
    "Book the dentist",
  ]);
  await list
    .getByRole("searchbox", { name: "Search threads" })
    .fill("passport");
  const results = list.getByRole("list", { name: "Results" });
  const pin = results.getByRole("button", {
    name: "Pin Renew the passport",
    exact: true,
  });
  await pin.focus();
  await pin.press("Enter");
  const unpin = results.getByRole("button", {
    name: "Unpin Renew the passport",
    exact: true,
  });
  await unpin.waitFor();
  await until(() => focused(unpin));
});

test("an open thread slows its reads once nothing changes and speeds up on focus or a change", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const id = await start(f, "Plan the move");
  // Settled: work in flight keeps the 2 s reads.
  f.runtime.reply(1, "Noted.");
  await until(
    () => !f.db.prepare("SELECT 1 FROM runs WHERE state = 'running'").get(),
  );
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  // Polling alone: a change event would add reads the cadence does not make.
  await page.route("**/api/assistant/v1/events", (route) => route.abort());
  await signIn(page, web, "/threads");
  // Paused before the thread opens, so its reads happen only when the test moves the clock.
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
  let reads = 0;
  page.on("requestfinished", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname.endsWith(`/threads/${id}`)
    )
      reads++;
  });
  await page.goto(`${web.origin}/threads/${id}`);
  await heading(page, "Plan the move").waitFor();
  await until(() => reads > 0);
  /** Lets a finished read reach the page and the next one be scheduled. */
  const settle = async () => {
    for (let i = 0; i < 3; i++)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => resolve();
            channel.port2.postMessage(0);
          }),
      );
  };
  /** The reads `action` causes, once they have finished. */
  const readsAfter = async (action: () => Promise<unknown>) => {
    const before = reads;
    await action();
    await until(() => reads - before >= 1);
    await settle();
    return reads - before;
  };
  const run = (ms: number) => page.clock.runFor(ms);
  // Moves time on without firing the intervening reads, as a long quiet spell does.
  const skip = (ms: number) => page.clock.fastForward(ms);
  const quiet = async (ms: number) => {
    const before = reads;
    await run(ms);
    await settle();
    return reads - before;
  };

  // Every 2 s at first.
  for (let i = 0; i < 3; i++)
    assert.equal(await readsAfter(() => run(2000)), 1);
  // After 60 s in which nothing changed: every 15 s.
  assert.equal(await readsAfter(() => skip(60_000)), 1);
  assert.equal(await quiet(2000), 0);
  assert.equal(await quiet(10_000), 0);
  assert.equal(await readsAfter(() => run(3000)), 1);
  // Focus reads at once and returns to every 2 s.
  const focus = () =>
    page.evaluate(() => window.dispatchEvent(new Event("focus")));
  assert.equal(await readsAfter(focus), 1);
  assert.equal(await readsAfter(() => run(2000)), 1);
  // The same when the page becomes visible again.
  assert.equal(await readsAfter(() => skip(60_000)), 1);
  assert.equal(await quiet(2000), 0);
  const visible = () =>
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(await readsAfter(visible), 1);
  assert.equal(await readsAfter(() => run(2000)), 1);
  // A command of the view reads at once and returns to every 2 s.
  assert.equal(await readsAfter(() => skip(60_000)), 1);
  assert.equal(
    await readsAfter(() =>
      page.getByRole("button", { name: "Archive" }).click(),
    ),
    1,
  );
  assert.equal(await readsAfter(() => run(2000)), 1);
  // A change another client makes, seen by a slow read, returns to every 2 s.
  assert.equal(await readsAfter(() => skip(60_000)), 1);
  await f.service.assistant.threadCommand(
    id,
    "restore",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  assert.equal(await readsAfter(() => run(15_000)), 1);
  await page.getByRole("button", { name: "Archive", exact: true }).waitFor();
  assert.equal(await readsAfter(() => run(2000)), 1);
});

/**
 * An open thread under a paused clock, as the cadence test sets one up, whose reads can be made
 * to fail. `readsAfter` counts the reads that finish; `failed` counts those it refused.
 */
async function pausedThread(t: TestContext, browser: Browser) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const id = await start(f, "Plan the move");
  // Settled: work in flight keeps the 2 s reads, so a quiet spell needs none.
  f.runtime.reply(1, "Noted.");
  await until(
    () => !f.db.prepare("SELECT 1 FROM runs WHERE state = 'running'").get(),
  );
  const page = await browser.newPage({ viewport: desktop });
  page.setDefaultTimeout(5000);
  // Polling alone: a change event would add reads the cadence does not make.
  await page.route("**/api/assistant/v1/events", (route) => route.abort());
  await signIn(page, web, "/threads");
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
  let reads = 0;
  let failed = 0;
  let failing = false;
  page.on("requestfinished", (r) => {
    if (
      r.method() === "GET" &&
      new URL(r.url()).pathname.endsWith(`/threads/${id}`)
    )
      reads++;
  });
  await page.route(`**/api/assistant/v1/threads/${id}`, (route) => {
    if (!failing || route.request().method() !== "GET") return route.continue();
    failed++;
    return route.abort();
  });
  await page.goto(`${web.origin}/threads/${id}`);
  await heading(page, "Plan the move").waitFor();
  await until(() => reads > 0);
  const settle = async () => {
    for (let i = 0; i < 3; i++)
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = () => resolve();
            channel.port2.postMessage(0);
          }),
      );
  };
  return {
    page,
    web,
    failed: () => failed,
    fail: (on: boolean) => {
      failing = on;
    },
    settle,
    readsAfter: async (action: () => Promise<unknown>) => {
      const before = reads;
      await action();
      await until(() => reads - before >= 1);
      await settle();
      return reads - before;
    },
    run: (ms: number) => page.clock.runFor(ms),
    skip: (ms: number) => page.clock.fastForward(ms),
  };
}

test("after a quiet spell, retrying a failed thread read reads at once and returns to every 2 s", async (t, browser) => {
  const { page, fail, failed, readsAfter, run, skip } = await pausedThread(
    t,
    browser,
  );
  fail(true);
  await skip(60_000);
  await until(() => failed() > 0);
  const retry = page.getByRole("button", { name: "Try again" });
  await retry.waitFor();
  fail(false);
  assert.equal(await readsAfter(() => retry.click()), 1);
  assert.equal(await readsAfter(() => run(2000)), 1);
});

test("after a quiet spell, signing in again polls the thread within 2 s", async (t, browser) => {
  const { page, web, readsAfter, run, skip } = await pausedThread(t, browser);
  assert.equal(await readsAfter(() => skip(60_000)), 1);
  // The session ends under the thread, and the next slow read finds it ended.
  await endSession(page);
  await run(15_000);
  await page.getByText("Your session ended.").waitFor();
  await readsAfter(() => signInAgain(page, web));
  assert.equal(await readsAfter(() => run(2000)), 1);
});
