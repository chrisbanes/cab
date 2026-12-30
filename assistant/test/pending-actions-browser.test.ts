import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  signIn,
  until,
  untilTaskWorkSettles,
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

/**
 * Signs out, holding the request back so the app reports the operator still signed in. Returns
 * what makes that sign-out take effect after all.
 */
async function heldSignOut(page: Page) {
  let token = "";
  await page.route(
    "**/api/logout",
    (route) => {
      token = route.request().headers()["x-csrf-token"] ?? "";
      return route.abort();
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await page
    .getByRole("alert")
    .getByText("Couldn't sign out. You're still signed in. Try again.")
    .waitFor();
  assert.ok(token);
  return {
    token,
    takesEffect: () =>
      page.evaluate(
        (token) =>
          fetch("/api/logout", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": token,
            },
            body: "{}",
          }),
        token,
      ),
  };
}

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

test("Escape in an open disclosure on Today closes it, and only the next Escape undoes", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  const sent = posted(page);
  await page.goto(`${web.origin}/today/${id}`);
  await page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Yes" })
    .click();
  const bar = undoBar(page);
  await bar.waitFor();
  const help = page.locator("details.key-help");
  const summary = help.locator("summary");
  await summary.click();
  await page.keyboard.press("Escape");
  assert.equal(await help.getAttribute("open"), null);
  assert.equal(
    await summary.evaluate((el) => el === document.activeElement),
    true,
  );
  assert.equal(await bar.count(), 1);
  await page.keyboard.press("Escape");
  await bar.waitFor({ state: "detached" });
  // Past the window: a bar that had only run out would have sent the answer.
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(stored(f, id).status, "open");
});

test("Escape in an open next-step prompt closes it, and only the next Escape takes the step back", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Add the export");
  await page.getByRole("button", { name: "Send" }).click();
  await until(() => f.runtime.turns === 1);
  const steps = [{ label: "Write the tests", prompt: "Write tests." }];
  assert.equal(f.runtime.offerNextSteps(1, { steps }).success, true);
  f.runtime.reply(1, "Done.");
  const { id } = f.db.prepare("SELECT id FROM tasks").get() as { id: string };
  await untilTaskWorkSettles(f, id);
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/choose")) sent.push(r.url());
  });
  await page.goto(`${web.origin}/today`);
  await page.locator('[id^="today-row-"]').click();
  const group = page.getByRole("group", { name: "Next steps" });
  await group.getByRole("button", { name: "Write the tests" }).click();
  const sending = group.getByText("Sending “Write the tests”…");
  await sending.waitFor();
  const prompt = group.locator("details.next-step-prompt");
  const summary = prompt.locator("summary");
  await summary.click();
  await page.keyboard.press("Escape");
  assert.equal(await prompt.getAttribute("open"), null);
  assert.equal(
    await summary.evaluate((el) => el === document.activeElement),
    true,
  );
  assert.equal(await sending.count(), 1);
  await page.keyboard.press("Escape");
  await sending.waitFor({ state: "detached" });
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
});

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
  // Answered, it is listed under Answered, not among the open rows.
  await page
    .locator(`[data-section="sent"] #today-row-${id}`)
    .waitFor({ state: "attached" });
  assert.equal(
    await page.locator(`[data-section="waiting"] #today-row-${id}`).count(),
    0,
  );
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

for (const record of ["current", "stored before snooze revisions"] as const)
  test(`an unconfirmed snooze replayed after another client's snooze: ${record}`, async (t, browser) => {
    const { f, web, page } = await signedInPage(t, browser);
    const [id] = await asked(f, ["Ship it?"]);
    assert.ok(id);
    await page.goto(`${web.origin}/today/${id}`);
    await page.route(`**/decisions/${id}/snooze`, (route) => route.abort());
    const card = page.locator(`#decision-${id}`);
    await card.locator('summary[aria-label="Snooze decision"]').click();
    await card.getByRole("menuitem", { name: "For 1 hour" }).click();
    await page.getByRole("button", { name: "Retry" }).first().waitFor({
      timeout: 15_000,
    });
    const [commandId] = await storedActions(page);
    assert.ok(commandId);
    if (record !== "current")
      await page.evaluate((key) => {
        const { snoozeRevision, ...old } = JSON.parse(
          sessionStorage.getItem(key)!,
        );
        sessionStorage.setItem(key, JSON.stringify(old));
      }, `cab.assistant.pending-action.v1:${commandId}`);
    const newer = Date.now() + 5 * 3_600_000;
    await f.service.assistant.snoozeDecision(
      id,
      { commandId: randomUUID(), until: newer },
      f.service.access(),
      () => {},
    );
    const wakesAt = () =>
      (
        f.db
          .prepare("SELECT snoozedUntil FROM questions WHERE id = ?")
          .get(id) as { snoozedUntil: number }
      ).snoozedUntil;
    await page.unroute(`**/decisions/${id}/snooze`);
    // A record is rewritten in storage, so only a reload reads it; otherwise show the tab again.
    if (record === "current")
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
    else await page.reload();
    await until(async () => (await storedActions(page)).length === 0, 10_000);
    if (record === "current") {
      // The line is on its question, now under Snoozed.
      await page.locator(`#today-row-${id}`).click();
      await page
        .getByText("Couldn't snooze. It changed meanwhile; showing the latest.")
        .waitFor();
      assert.equal(wakesAt(), newer);
    } else {
      // It carries no expected revision, so it parses, replays and applies as it used to.
      assert.ok(wakesAt() < newer);
    }
  });

test("a snooze set elsewhere during a snooze's Undo window ends it and sends nothing", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  const sent = posted(page);
  await page.goto(`${web.origin}/today/${id}`);
  const card = page.locator(`#decision-${id}`);
  await card.locator('summary[aria-label="Snooze decision"]').click();
  await card.getByRole("menuitem", { name: "For 1 hour" }).click();
  await undoBar(page).waitFor();
  const newer = Date.now() + 5 * 3_600_000;
  await f.service.assistant.snoozeDecision(
    id,
    { commandId: randomUUID(), until: newer },
    f.service.access(),
    () => {},
  );
  await undoBar(page).waitFor({ state: "detached" });
  await page.locator(`#today-row-${id}`).click();
  await page
    .getByText("so your choice was cancelled and nothing was sent")
    .waitFor();
  assert.deepEqual(sent, []);
  assert.deepEqual(await storedActions(page), []);
  assert.equal(
    (
      f.db
        .prepare("SELECT snoozedUntil FROM questions WHERE id = ?")
        .get(id) as { snoozedUntil: number }
    ).snoozedUntil,
    newer,
  );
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
      "Couldn't sign out: 1 choice isn't confirmed as recorded. Retry or discard it on its question, or in the bar at the foot of the page, then sign out.",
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

test("a tap while sign-out waits on a send starts nothing that sign-out could clear", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [first, second] = await asked(f, ["Ship it?", "Tag it?"]);
  assert.ok(first && second);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`**/decisions/${first}/answer`, async (route) => {
    await held;
    return route.continue();
  });
  let secondSends = 0;
  await page.route(`**/decisions/${second}/answer`, (route) => {
    secondSends += 1;
    return route.continue();
  });
  await page.goto(`${web.origin}/today/${first}`);
  await page
    .locator(`#decision-${first}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  await page.getByRole("button", { name: "Sign out" }).click();
  // Past the double-tap guard, while sign-out still waits on the first send.
  await page.waitForTimeout(600);
  await page
    .locator(`#decision-${second}`)
    .getByRole("button", { name: "Yes" })
    .click();
  assert.equal((await storedActions(page)).length, 1);
  release();
  await page.getByLabel("Password").waitFor();
  assert.equal(stored(f, first).status, "answered");
  assert.equal(stored(f, second).status, "open");
  assert.equal(secondSends, 0);
});

test("an action recorded though its answer was lost is resent under its own command before signing out, and on showing the page again", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [first, second] = await asked(f, ["Ship it?", "Tag it?"]);
  assert.ok(first && second);
  // Each first send reaches the service, but its answer never reaches the page, as when a
  // phone locks mid-send; later sends go through.
  const bodies: Record<string, { commandId: string }[]> = {};
  for (const id of [first, second])
    await page.route(`**/decisions/${id}/answer`, async (route) => {
      bodies[id] ??= [];
      const sent = bodies[id];
      sent.push(route.request().postDataJSON());
      if (sent.length > 1) return route.continue();
      await route.fetch();
      return route.abort();
    });

  // Shown again, the page resends it; Today no longer lists the question, which was recorded.
  await page.goto(`${web.origin}/today/${first}`);
  await page
    .locator(`#decision-${first}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await until(() => stored(f, first).status === "answered");
  await until(() => bodies[first]?.length === 1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await until(async () => (await storedActions(page)).length === 0);
  assert.equal(bodies[first]?.length, 2);
  assert.equal(bodies[first]?.[1]?.commandId, bodies[first]?.[0]?.commandId);

  // Sign out resends one whose outcome is unknown, finds it recorded and signs out. The
  // wait clears the double-tap guard, which would refuse this tap so soon after the last.
  await page.waitForTimeout(600);
  await page
    .locator(`#decision-${second}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await until(() => stored(f, second).status === "answered", 10_000);
  // The page has read it as answered: it is listed under Answered.
  await page
    .locator(`[data-section="sent"] #today-row-${second}`)
    .waitFor({ state: "attached", timeout: 15_000 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByLabel("Password").waitFor();
  assert.equal(bodies[second]?.length, 2);
  assert.equal(bodies[second]?.[1]?.commandId, bodies[second]?.[0]?.commandId);
});

test("a replay whose outcome stays unknown brings the question back as Not confirmed, its answer kept for Retry", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  await page.goto(`${web.origin}/today/${id}`);
  await page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  const [commandId] = await storedActions(page);
  assert.ok(commandId);
  const key = `cab.assistant.pending-action.v1:${commandId}`;
  const record = await page.evaluate((key) => sessionStorage.getItem(key), key);
  assert.ok(record);
  await page.keyboard.press("Escape");
  await undoBar(page).waitFor({ state: "detached" });
  await page.evaluate(
    ([key, value]) => sessionStorage.setItem(key!, value!),
    [key, record],
  );
  await page.route(`**/decisions/${id}/answer`, (route) => route.abort());
  await page.reload();
  const row = page.locator(`#today-row-${id}`);
  await row.getByText("Not confirmed").waitFor({ timeout: 10_000 });
  await row.click();
  const card = page.locator(`#decision-${id}`);
  await card.getByText(/^Answering “Yes”: we couldn't confirm/).waitFor();
  await card.getByRole("button", { name: "Retry answer" }).waitFor();
  assert.equal(
    await card.getByRole("radio", { name: "Yes" }).isChecked(),
    true,
  );
  assert.equal(stored(f, id).status, "open");
  assert.deepEqual(await storedActions(page), [commandId]);
});

test("a sign-out that took effect late keeps an action taken meanwhile, which the new sign-in sends once", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  await page.goto(`${web.origin}/today/${id}`);
  // The sign-out never reaches the server, so it reports the operator still signed in.
  await page.route("**/api/logout", (route) => route.abort(), { times: 1 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await page
    .getByRole("alert")
    .getByText("Couldn't sign out. You're still signed in. Try again.")
    .waitFor();
  // An answer taken since meets a 401, as if that sign-out had taken effect after all.
  const bodies: { commandId: string }[] = [];
  await page.route(`**/decisions/${id}/answer`, (route) => {
    bodies.push(route.request().postDataJSON());
    if (bodies.length === 1)
      return route.fulfill({ status: 401, json: { error: {} } });
    return route.continue();
  });
  await page
    .locator(`#decision-${id}`)
    .getByRole("button", { name: "Yes" })
    .click();
  await undoBar(page).waitFor();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  // The late cleanup keeps its stored record, which the new sign-in sends again, once.
  await until(() => stored(f, id).status === "answered", 10_000);
  await until(async () => (await storedActions(page)).length === 0);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1]?.commandId, bodies[0]?.commandId);
  await page.reload();
  await page.locator(`#today-row-${id}`).waitFor({ state: "detached" });
  assert.equal(bodies.length, 2);
});

for (const replay of ["unknown", "succeeding"] as const)
  test(`a provider gone by a late sign-out sends nothing, and its action is replayed by the new sign-in: ${replay} replay`, async (t, browser) => {
    const { f, web, page } = await signedInPage(t, browser);
    const [id] = await asked(f, ["Ship it?"]);
    assert.ok(id);
    // A send made while leaving, with keepalive or resent without it, slips past the routes
    // below, so here it never leaves.
    await page.addInitScript(() => {
      const send = window.fetch.bind(window);
      let leaving = false;
      addEventListener("pagehide", () => {
        leaving = true;
      });
      window.fetch = (input, init) =>
        init?.keepalive || leaving
          ? Promise.reject(new TypeError("Left"))
          : send(input, init);
    });
    await page.goto(`${web.origin}/today/${id}`);
    const signOut = await heldSignOut(page);
    const tokens: string[] = [];
    await page.route(`**/decisions/${id}/answer`, (route) => {
      const token = route.request().headers()["x-csrf-token"] ?? "";
      tokens.push(token);
      // The ended session's send reaches the service, which refuses it.
      return replay === "unknown" && token !== signOut.token
        ? route.abort()
        : route.continue();
    });
    await page
      .locator(`#decision-${id}`)
      .getByRole("button", { name: "Yes" })
      .click();
    await undoBar(page).waitFor();
    const started = Date.now();
    const [commandId] = await storedActions(page);
    // It takes effect after all, and the next read meets the 401. Not by a click: a read already in
    // flight may meet it first and take the navigation away.
    await signOut.takesEffect();
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await page.getByLabel("Password").fill(web.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.locator("main.page h1").waitFor();
    assert.ok(Date.now() - started < 5000, "signed in within the Undo window");
    // Past the end of the gone provider's window.
    await page.waitForTimeout(5500);
    assert.equal(tokens.length, 1);
    assert.notEqual(tokens[0], signOut.token);
    if (replay === "succeeding") {
      assert.equal(stored(f, id).status, "answered");
      assert.deepEqual(await storedActions(page), []);
      return;
    }
    assert.deepEqual(await storedActions(page), [commandId]);
    // From the list: an address opened while the replay is still sending is dropped.
    await page.goto(`${web.origin}/today`);
    const row = page.locator(`#today-row-${id}`);
    await row.getByText("Not confirmed").waitFor();
    await row.click();
    await page
      .locator(`#decision-${id}`)
      .getByRole("button", { name: "Retry answer" })
      .waitFor();
    assert.equal(stored(f, id).status, "open");
  });

for (const failure of ["401", "network"] as const)
  test(`a send failing after its provider has gone keeps its record through a second sign-out: ${failure}`, async (t, browser) => {
    const { f, web, page } = await signedInPage(t, browser);
    const [id] = await asked(f, ["Ship it?"]);
    assert.ok(id);
    await page.goto(`${web.origin}/today/${id}`);
    const signOut = await heldSignOut(page);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sends = 0;
    await page.route(`**/decisions/${id}/answer`, async (route) => {
      sends += 1;
      if (sends > 1) return route.continue();
      await held;
      return failure === "401" ? route.continue() : route.abort();
    });
    await page
      .locator(`#decision-${id}`)
      .getByRole("button", { name: "Yes" })
      .click();
    await undoBar(page).waitFor();
    const [commandId] = await storedActions(page);
    assert.ok(commandId);
    // The operator tries again: sign-out drains the action.
    await page.getByRole("button", { name: "Sign out" }).click();
    await until(() => sends === 1);
    // The first sign-out takes effect, and a read meets the 401 while the send is in flight.
    await signOut.takesEffect();
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await page.getByLabel("Password").waitFor();
    assert.deepEqual(
      await storedActions(page),
      [commandId],
      "kept at teardown",
    );
    release();
    await page.waitForTimeout(1500);
    assert.equal(stored(f, id).status, "open");
    assert.deepEqual(
      await storedActions(page),
      [commandId],
      "kept after the in-flight send failed",
    );
    await page.getByLabel("Password").fill(web.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await until(() => stored(f, id).status === "answered", 5000);
  });

test("a choice the tab can't store isn't taken: its question stays, saying so", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const [id] = await asked(f, ["Ship it?"]);
  assert.ok(id);
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith("cab.assistant.pending-action.v1:"))
        throw new DOMException("Full", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  const sent = posted(page);
  await page.goto(`${web.origin}/today/${id}`);
  const card = page.locator(`#decision-${id}`);
  await card.getByRole("button", { name: "Yes" }).click();
  await card
    .getByRole("alert")
    .getByText("Couldn't keep this choice in this tab, so nothing was sent.", {
      exact: false,
    })
    .waitFor();
  assert.equal(await undoBar(page).count(), 0);
  assert.equal(await card.getAttribute("data-status"), "open");
  await page.waitForTimeout(5500);
  assert.deepEqual(sent, []);
  assert.equal(stored(f, id).status, "open");
});
