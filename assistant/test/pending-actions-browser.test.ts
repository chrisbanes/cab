import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  signIn,
  until,
} from "./fixtures.js";

/** Asks one yes-or-no question for each label from an outside agent; returns their ids. */
async function asked(f: Fixture, labels: string[]) {
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
  });
  const ids: string[] = [];
  for (const label of labels) {
    const { response } = await f.service.assistant.askFromOutside(
      credential.id,
      {
        commandId: randomUUID(),
        form: {
          version: 1,
          questions: [
            {
              id: "go",
              kind: "single-choice",
              label,
              required: true,
              customAllowed: false,
              options: [
                { id: "yes", label: "Yes", description: "Goes ahead." },
                { id: "no", label: "No", description: "Stops here." },
              ],
            },
          ],
        },
      },
      f.service.access(),
      () => {},
    );
    ids.push(response.decision.id);
  }
  return ids;
}

const stored = (f: Fixture, id: string) =>
  f.db
    .prepare("SELECT status, dismissedAt FROM questions WHERE id = ?")
    .get(id) as { status: string; dismissedAt: number | null };

/** The app's Undo bar, shown while an action's window runs. */
const undoBar = (page: Page) => page.locator(".undo-bar[data-shown]");

/** The command ids of the actions this tab has stored and not yet seen settled. */
const storedActions = (page: Page) =>
  page.evaluate(() =>
    Object.keys(sessionStorage)
      .filter((key) => key.startsWith("cab.assistant.pending-action.v1:"))
      .map((key) => key.slice(key.indexOf(":") + 1)),
  );

/** Every decision command the page posts, by path. */
function posted(page: Page) {
  const paths: string[] = [];
  page.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (r.method() === "POST" && pathname.includes("/decisions/"))
      paths.push(pathname);
  });
  return paths;
}

test("an Undo window runs on across pages, where Undo and Escape take back the latest action first", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [first, second] = await asked(f, ["Ship it?", "Tag it?"]);
  assert.ok(first && second);
  const sent = posted(page);
  await page.goto(`${web.origin}/today/${first}`);
  await page
    .locator(`#decision-${first}`)
    .getByRole("button", { name: "Yes" })
    .click();
  const next = page.locator(`#decision-${second}`);
  await next.waitFor();
  // Past the double-tap guard.
  await page.waitForTimeout(600);
  await next.getByRole("button", { name: "Dismiss" }).click();

  await page.getByRole("link", { name: "Threads" }).click();
  const bar = undoBar(page);
  await bar.getByText("Dismissing “Tag it?”").waitFor();
  await bar.getByRole("button", { name: "Undo" }).click();
  await bar.getByText("Answering “Yes”").waitFor();
  await page.keyboard.press("Escape");
  await bar.waitFor({ state: "detached" });

  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(stored(f, first).status, "open");
  assert.equal(stored(f, second).dismissedAt, null);
  await page.getByRole("link", { name: "Today" }).click();
  await page.locator(`#today-row-${first}`).waitFor();
  await page.locator(`#today-row-${second}`).waitFor();
});

test("hiding the page during an Undo window sends the action at once, with keepalive", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    const kept: string[] = [];
    Object.assign(window, { kept });
    window.fetch = (input, init) => {
      if (init?.keepalive) kept.push(String(input));
      return send(input, init);
    };
  });
  await page.goto(`${web.origin}/today/${id}`);
  await page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  // As locking the phone or switching apps does: timers stop, so the page sends now.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await until(() => stored(f, id).status === "answered", 2000);
  const kept = await page.evaluate(
    () => (window as unknown as { kept: string[] }).kept,
  );
  assert.ok(
    kept.some((url) => url.endsWith(`/decisions/${id}/answer`)),
    `${kept}`,
  );
  await undoBar(page).waitFor({ state: "detached" });
  await until(async () => (await storedActions(page)).length === 0);
});

test("a reload during an Undo window records the action once", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  const sent = posted(page);
  await page.goto(`${web.origin}/today/${id}`);
  await page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  await page.reload();
  // Sent as the page hides, or replayed from storage once it loads.
  await until(() => stored(f, id).status === "answered", 10_000);
  await until(async () => (await storedActions(page)).length === 0);
  assert.equal(await page.locator(`#today-row-${id}`).count(), 0);
  assert.ok(sent.length <= 2, `${sent}`);
});

test("an action stored when its tab closed before sending is replayed under its own command once the tab is back", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  await page.goto(`${web.origin}/today/${id}`);
  await page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  // What the tab held when it closed: the action, stored before its window started.
  const [commandId] = await storedActions(page);
  assert.ok(commandId);
  const record = await page.evaluate(
    (key) => sessionStorage.getItem(key),
    `cab.assistant.pending-action.v1:${commandId}`,
  );
  assert.ok(record);
  await page.keyboard.press("Escape");
  await undoBar(page).waitFor({ state: "detached" });
  await page.evaluate(
    ([key, value]) => sessionStorage.setItem(key!, value!),
    [`cab.assistant.pending-action.v1:${commandId}`, record],
  );
  const bodies: { commandId: string }[] = [];
  await page.route(`**/decisions/${id}/answer`, (route) => {
    bodies.push(route.request().postDataJSON());
    return route.continue();
  });
  await page.reload();
  await until(() => stored(f, id).status === "answered", 10_000);
  assert.deepEqual(
    bodies.map((body) => body.commandId),
    [commandId],
  );
  await until(async () => (await storedActions(page)).length === 0);
});

test("signing out during an Undo window sends the action first, and one not confirmed keeps the operator signed in", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [first, second] = await asked(f, ["Ship it?", "Tag it?"]);
  assert.ok(first && second);
  await page.goto(`${web.origin}/today/${first}`);
  await page
    .locator(`#decision-${first}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Password").waitFor();
  assert.equal(stored(f, first).status, "answered");

  // An answer whose outcome can't be confirmed is never signed out from under its Retry.
  await signIn(page, web, `/today/${second}`);
  await page.route(`**/decisions/${second}/answer`, (route) => route.abort());
  await page
    .locator(`#decision-${second}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  await page.getByRole("button", { name: "Sign out" }).click();
  await page
    .getByRole("alert")
    .getByText(
      "Couldn't sign out: 1 choice isn't confirmed as recorded. Retry or discard it on Today, then sign out.",
    )
    .waitFor();
  assert.equal(await page.getByLabel("Password").count(), 0);
  assert.equal(stored(f, second).status, "open");
  // It waits on Today as Not confirmed, its answer kept for Retry.
  await page
    .locator(`#today-row-${second}`)
    .getByText("Not confirmed")
    .waitFor();
});
