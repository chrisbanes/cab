import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  signIn,
  until,
} from "./fixtures.js";

async function start(f: Fixture, text: string) {
  return (
    await f.service.assistant.start(
      { commandId: randomUUID(), text },
      f.service.access(),
    )
  ).response.thread.id;
}

test("Automations lists each watch and opens it, its home thread and back", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  const home = await start(f, "Track the 2.0 release");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the release status",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Automations" })
    .click();
  await page.getByRole("heading", { level: 1, name: "Automations" }).waitFor();
  const row = page.getByRole("list", { name: "Watches" }).getByRole("listitem");
  await row.getByText("Every hour").waitFor();
  await row.getByText("Active", { exact: true }).waitFor();
  await row.getByText("Created by you").waitFor();
  await row.getByText("No finished runs").waitFor();

  await row.getByRole("link", { name: "Check the release status" }).click();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  assert.equal(
    new URL(page.url()).pathname,
    `/automations/${response.watch.id}`,
  );
  const summary = page.getByRole("region", { name: "Watch" });
  await summary.getByText("Created by you").waitFor();
  await summary.getByRole("link", { name: "Track the 2.0 release" }).click();
  await page
    .getByRole("heading", { level: 1, name: "Track the 2.0 release" })
    .waitFor();
  assert.equal(new URL(page.url()).pathname, `/threads/${home}`);

  await page.goBack();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  await page.goBack();
  await page.getByRole("heading", { level: 1, name: "Automations" }).waitFor();
  assert.equal(new URL(page.url()).pathname, "/automations");
});

test("a watch is created from its thread, then edited, paused, resumed and removed after confirming", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch supplier prices");
  await page.goto(`${web.origin}/threads/${home}`);
  await page.getByRole("link", { name: "Watch this thread" }).click();
  await page.getByRole("heading", { level: 1, name: "New watch" }).waitFor();
  await page.getByRole("link", { name: "Watch supplier prices" }).waitFor();
  await page.getByLabel("Instruction").fill("Check supplier prices");
  await page.getByLabel("Run every (minutes)").fill("30");
  await page.getByRole("button", { name: "Create watch" }).click();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  const summary = page.getByRole("region", { name: "Watch" });
  await summary.getByText("Every 30 minutes").waitFor();
  await summary.getByText("Created by you").waitFor();
  const [stored] = f.db
    .prepare("SELECT id, homeThreadId, createdBy FROM watches")
    .all() as { id: string; homeThreadId: string; createdBy: string }[];
  assert.deepEqual(
    [stored?.homeThreadId, stored?.createdBy],
    [home, "operator"],
  );
  assert.equal(new URL(page.url()).pathname, `/automations/${stored?.id}`);

  await page.getByLabel("Run every (minutes)").fill("120");
  await page.getByRole("button", { name: "Save" }).click();
  await summary.getByText("Every 2 hours").waitFor();

  await page.getByRole("button", { name: "Pause" }).click();
  await summary.getByText("Paused", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Resume" }).click();
  await summary.getByText("Active", { exact: true }).waitFor();

  // The confirmation states the consequences and opens on the safe choice; Escape keeps it.
  const remove = page.getByRole("button", { name: "Remove watch" });
  await remove.click();
  const dialog = page.getByRole("dialog", { name: "Remove this watch?" });
  await dialog.getByText("It will never run again").waitFor();
  await dialog
    .getByText("Its runs and their messages in the home thread are kept")
    .waitFor();
  await dialog
    .getByText(
      "A run already handed to the agent can still finish and add its reply to the home thread",
    )
    .waitFor();
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Keep watch",
  );
  // Centred and wholly inside the window, on a desktop and on a phone.
  const desktop = page.viewportSize()!;
  for (const size of [desktop, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    const box = (await dialog.boundingBox())!;
    assert.ok(Math.abs(box.x + box.width / 2 - size.width / 2) <= 2);
    assert.ok(Math.abs(box.y + box.height / 2 - size.height / 2) <= 2);
    assert.ok(box.x >= 0 && box.x + box.width <= size.width);
    assert.ok(box.y >= 0 && box.y + box.height <= size.height);
  }
  await page.setViewportSize(desktop);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Remove watch",
  );
  assert.equal(
    (f.db.prepare("SELECT state FROM watches").get() as { state: string })
      .state,
    "active",
  );

  await remove.click();
  await dialog.getByRole("button", { name: "Remove", exact: true }).click();
  await summary.getByText("It won't run again").waitFor();
  await summary.getByText("Removed", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Pause" }).count(), 0);
  assert.equal(
    (f.db.prepare("SELECT state FROM watches").get() as { state: string })
      .state,
    "removed",
  );
});

test("a daily watch is created at a local time in its zone, shown in that zone, and edited", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Morning digest");
  await page.goto(`${web.origin}/threads/${home}`);
  await page.getByRole("link", { name: "Watch this thread" }).click();
  await page.getByRole("heading", { level: 1, name: "New watch" }).waitFor();
  await page.getByLabel("Instruction").fill("Summarise the news");
  await page.getByLabel("Schedule").selectOption({ label: "Daily at a time" });
  await page.getByLabel("Time", { exact: true }).fill("09:00");
  const zone = page.getByLabel("Time zone");
  await zone.fill("Asia/Atlantis");
  await page.getByText("This browser doesn't know that time zone").waitFor();
  assert.ok(
    await page.getByRole("button", { name: "Create watch" }).isDisabled(),
  );
  await zone.fill("Asia/Tokyo");
  await page.getByRole("button", { name: "Create watch" }).click();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();

  const stored = f.db
    .prepare(
      "SELECT id, dailyTime, timeZone, intervalMinutes, nextDueAt FROM watches",
    )
    .get() as {
    id: string;
    dailyTime: string;
    timeZone: string;
    intervalMinutes: number;
    nextDueAt: number;
  };
  assert.deepEqual(
    [stored.dailyTime, stored.timeZone, stored.intervalMinutes],
    ["09:00", "Asia/Tokyo", 1440],
  );
  // 09:00 in Tokyo is 00:00Z.
  assert.equal(new Date(stored.nextDueAt).getUTCHours(), 0);
  const nextRun = await page.evaluate(
    (at) =>
      `Next run ${new Date(at).toLocaleString(undefined, { timeZone: "Asia/Tokyo", dateStyle: "medium", timeStyle: "short" })}`,
    stored.nextDueAt,
  );
  const summary = page.getByRole("region", { name: "Watch" });
  await summary.getByText("Daily at 09:00 (Asia/Tokyo)").waitFor();
  await summary.getByText(nextRun).waitFor();
  assert.equal(await page.getByText("Every day").count(), 0);

  await page.getByLabel("Time", { exact: true }).fill("18:30");
  await page.getByRole("button", { name: "Save" }).click();
  await summary.getByText("Daily at 18:30 (Asia/Tokyo)").waitFor();

  await page.goto(`${web.origin}/automations`);
  const row = page.getByRole("list", { name: "Watches" }).getByRole("listitem");
  await row.getByText("Daily at 18:30 (Asia/Tokyo)").waitFor();
  await row.getByRole("link", { name: "Summarise the news" }).click();
  await page.getByLabel("Schedule").selectOption({ label: "On an interval" });
  await page.getByLabel("Run every (minutes)").fill("60");
  await page.getByRole("button", { name: "Save" }).click();
  await summary.getByText("Every hour").waitFor();
  assert.deepEqual(
    {
      ...f.db
        .prepare("SELECT dailyTime, timeZone, intervalMinutes FROM watches")
        .get(),
    },
    { dailyTime: null, timeZone: null, intervalMinutes: 60 },
  );
});

test("an instruction edit saves a daily watch whose zone this browser doesn't know, keeping its schedule", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Morning digest");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Summarise the news",
      daily: { time: "09:00", timeZone: "Europe/London" },
    },
    f.service.access(),
    () => {},
  );
  const id = response.watch.id;
  // A zone the service's Intl data knows and this browser's doesn't.
  f.db
    .prepare("UPDATE watches SET timeZone = 'Mars/Olympus' WHERE id = ?")
    .run(id);
  const stored = () => ({
    ...f.db
      .prepare(
        "SELECT instruction, dailyTime, timeZone, nextDueAt FROM watches WHERE id = ?",
      )
      .get(id),
  });
  const before = stored();
  await page.goto(`${web.origin}/automations/${id}`);
  const summary = page.getByRole("region", { name: "Watch" });
  await summary.getByText("Daily at 09:00 (Mars/Olympus)").waitFor();
  await page.getByLabel("Instruction").fill("Summarise the headlines");
  await page.getByRole("button", { name: "Save" }).click();
  await summary.getByText("Summarise the headlines").waitFor();
  assert.deepEqual(stored(), {
    ...before,
    instruction: "Summarise the headlines",
  });
});

test("a watch created as the session ends keeps its request, which replays once signed in again and creates one watch", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the train times");
  const path = `/automations/new?thread=${home}`;
  await page.goto(web.origin + path);
  await page.getByLabel("Instruction").fill("Check the train times");
  const watches = () =>
    (f.db.prepare("SELECT count(*) AS n FROM watches").get() as { n: number })
      .n;
  let sent: string | undefined;
  // The session ends while the service creates the watch, so its answer is sign-in.
  await page.route("**/api/assistant/v1/watches", async (route) => {
    sent = route.request().postData() ?? undefined;
    await route.fetch();
    await page.context().clearCookies();
    await route.fulfill({
      status: 401,
      json: { error: { code: "unauthenticated", message: "Sign in." } },
    });
  });
  await page.getByRole("button", { name: "Create watch" }).click();
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  await page.unroute("**/api/assistant/v1/watches");
  assert.equal(watches(), 1);

  await signIn(page, web, path);
  await page.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal(
    await page.getByLabel("Instruction").inputValue(),
    "Check the train times",
  );
  const retried = page.waitForRequest("**/api/assistant/v1/watches");
  await page.getByRole("button", { name: "Retry" }).click();
  assert.equal((await retried).postData(), sent);
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  assert.equal(watches(), 1);
});

test("a create answered after the form was left and its request discarded leaves the new draft and the page alone", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the ferry timetable");
  const path = `/automations/new?thread=${home}`;
  await page.goto(web.origin + path);
  await page.getByLabel("Instruction").fill("Check the ferry timetable");
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let answered = () => {};
  const done = new Promise<void>((resolve) => {
    answered = resolve;
  });
  await page.route("**/api/assistant/v1/watches", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
    answered();
  });
  const sent = page.waitForRequest(
    (r) =>
      r.url().endsWith("/api/assistant/v1/watches") && r.method() === "POST",
  );
  await page.getByRole("button", { name: "Create watch" }).click();
  await sent;
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Automations" })
    .click();
  await page.getByRole("heading", { level: 1, name: "Automations" }).waitFor();
  await page.goBack();
  await page.getByRole("button", { name: "Discard" }).click();
  await page.getByLabel("Instruction").fill("Check the ferry fares");
  release();
  await done;
  await page.getByRole("button", { name: "Create watch" }).waitFor();
  assert.equal(
    await page.getByLabel("Instruction").inputValue(),
    "Check the ferry fares",
  );
  assert.equal(new URL(page.url()).pathname, "/automations/new");
});

test("a schedule edit sends only what was typed, even after a poll changed the shown instruction", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the key rotation");
  await f.secret("vault-7731");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Rotate vault-7731 if it is older than a month",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  await page.clock.install();
  await page.goto(`${web.origin}/automations/${response.watch.id}`);
  const instruction = page.getByLabel("Instruction");
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Rotate [redacted] if it is older than a month")
    .waitFor();
  // The secret is no longer excluded: the next poll shows the whole instruction.
  await f.secret();
  await page.clock.runFor(5000);
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Rotate vault-7731 if it is older than a month")
    .waitFor();
  assert.equal(
    await instruction.inputValue(),
    "Rotate vault-7731 if it is older than a month",
  );
  await page.getByLabel("Run every (minutes)").fill("30");
  const saved = page.waitForRequest(
    (r) =>
      r.url().endsWith(`/watches/${response.watch.id}`) &&
      r.method() === "POST",
  );
  await page.getByRole("button", { name: "Save" }).click();
  const body = JSON.parse((await saved).postData() ?? "{}");
  assert.equal(body.intervalMinutes, 30);
  assert.equal("instruction" in body, false);
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Every 30 minutes")
    .waitFor();
  assert.equal(
    (
      f.db.prepare("SELECT instruction FROM watches").get() as {
        instruction: string;
      }
    ).instruction,
    "Rotate vault-7731 if it is older than a month",
  );
});

test("a read of a watch that never settles is ended, and the next poll succeeds", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the certificates");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the certificates",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  const id = response.watch.id;
  await page.clock.install();
  await page.goto(`${web.origin}/automations/${id}`);
  const summary = page.getByRole("region", { name: "Watch" });
  await summary.getByText("Check the certificates").waitFor();
  // Every read hangs until unrouted.
  let hung = 0;
  await page.route(`**/api/assistant/v1/watches/${id}`, () => {
    hung += 1;
  });
  await page.clock.runFor(5000);
  await until(() => hung === 1);
  await page.clock.runFor(10_000);
  const failed = page.getByRole("button", { name: "Try again" });
  await failed.waitFor();
  await summary.getByText("Check the certificates").waitFor();
  await page.unroute(`**/api/assistant/v1/watches/${id}`);
  // A tick is skipped while a read that started hanging too is still in flight, so tick until
  // that one has ended and a later poll has succeeded.
  await until(async () => {
    await page.clock.runFor(5000);
    return (await failed.count()) === 0;
  });
});

test("an edit started before the watch changed elsewhere is refused on save and keeps its typed text", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the backups");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the backups",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  const id = response.watch.id;
  await page.clock.install();
  await page.goto(`${web.origin}/automations/${id}`);
  const instruction = page.getByLabel("Instruction");
  await instruction.fill("Check the backups and restore one");
  await f.service.watches.update(
    id,
    {
      commandId: randomUUID(),
      revision: response.watch.revision,
      instruction: "Check the nightly backups",
    },
    f.service.access(),
    () => {},
  );
  await page.clock.runFor(5000);
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Check the nightly backups")
    .waitFor();
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Couldn't save. It changed meanwhile").waitFor();
  assert.equal(
    await instruction.inputValue(),
    "Check the backups and restore one",
  );
  const stored = () =>
    (
      f.db.prepare("SELECT instruction FROM watches").get() as {
        instruction: string;
      }
    ).instruction;
  assert.equal(stored(), "Check the nightly backups");
  // Seen the latest, a second Save overwrites it on purpose.
  await page.getByRole("button", { name: "Save" }).click();
  await until(() => stored() === "Check the backups and restore one");
});

test("a save refused after a poll landed while it was sent pins the draft to the refusal's read", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the renewals");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the renewals",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  const id = response.watch.id;
  await page.clock.install();
  await page.goto(`${web.origin}/automations/${id}`);
  const instruction = page.getByLabel("Instruction");
  await instruction.fill("Check the renewals due this week");
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived = () => {};
  const sent = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let hold = true;
  await page.route(`**/api/assistant/v1/watches/${id}`, async (route) => {
    if (route.request().method() !== "POST" || !hold) return route.continue();
    hold = false;
    arrived();
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: "Save" }).click();
  await sent;
  // A poll lands while the save waits; the watch then changes elsewhere.
  const polled = page.waitForResponse(
    (r) => r.url().endsWith(`/watches/${id}`) && r.request().method() === "GET",
  );
  await page.clock.runFor(5000);
  await polled;
  await f.service.watches.update(
    id,
    {
      commandId: randomUUID(),
      revision: response.watch.revision,
      instruction: "Check the overdue renewals",
    },
    f.service.access(),
    () => {},
  );
  release();
  await page.getByText("Couldn't save. It changed meanwhile").waitFor();
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Check the overdue renewals")
    .waitFor();
  const stored = () =>
    (
      f.db.prepare("SELECT instruction FROM watches").get() as {
        instruction: string;
      }
    ).instruction;
  await page.getByRole("button", { name: "Save" }).click();
  await until(() => stored() === "Check the renewals due this week");
});

test("a pause replayed after a change made elsewhere leaves a typed edit to be refused on save", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the invoices");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the invoices",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  const id = response.watch.id;
  await page.goto(`${web.origin}/automations/${id}`);
  const instruction = page.getByLabel("Instruction");
  await instruction.fill("Check the invoices and chase late ones");
  // The pause is applied, but its answer is lost.
  let lose = true;
  await page.route(`**/api/assistant/v1/watches/${id}`, async (route) => {
    if (route.request().method() !== "POST" || !lose) return route.continue();
    lose = false;
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Retry" }).waitFor();
  const paused = await f.service.watches.read(id, f.service.access());
  await f.service.watches.update(
    id,
    {
      commandId: randomUUID(),
      revision: paused.watch.revision,
      instruction: "Check the overdue invoices",
    },
    f.service.access(),
    () => {},
  );
  await page.getByRole("button", { name: "Retry" }).click();
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Check the overdue invoices")
    .waitFor();
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Couldn't save. It changed meanwhile").waitFor();
  assert.equal(
    await instruction.inputValue(),
    "Check the invoices and chase late ones",
  );
  assert.equal(
    (
      f.db.prepare("SELECT instruction FROM watches").get() as {
        instruction: string;
      }
    ).instruction,
    "Check the overdue invoices",
  );
});

test("an instruction typed but not saved survives pausing the watch and then saves", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the newsletter");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the newsletter queue",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  await page.goto(`${web.origin}/automations/${response.watch.id}`);
  const instruction = page.getByLabel("Instruction");
  await instruction.fill("Check the newsletter queue and bounces");
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Resume" }).waitFor();
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Paused", { exact: true })
    .waitFor();
  assert.equal(
    await instruction.inputValue(),
    "Check the newsletter queue and bounces",
  );
  // The operator's own pause doesn't make the draft stale.
  await page.getByRole("button", { name: "Save" }).click();
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Check the newsletter queue and bounces")
    .waitFor();
  assert.equal(await page.getByText("It changed meanwhile").count(), 0);
});

test("a watch whose instruction can't be shown keeps it on a schedule edit and takes a typed replacement", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the mailing list");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the mailing list",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  const id = response.watch.id;
  // Every read shows the instruction withheld, as when it can't be redacted safely.
  await page.route(`**/api/assistant/v1/watches/${id}`, async (route) => {
    const fetched = await route.fetch();
    const body = await fetched.json();
    body.watch.instruction = null;
    await route.fulfill({ response: fetched, json: body });
  });
  await page.goto(`${web.origin}/automations/${id}`);
  await page.getByText("Leave this empty to keep it").waitFor();
  const stored = () =>
    f.db
      .prepare("SELECT instruction, intervalMinutes FROM watches WHERE id = ?")
      .get(id) as { instruction: string; intervalMinutes: number };

  await page.getByLabel("Run every (minutes)").fill("90");
  await page.getByRole("button", { name: "Save" }).click();
  await page
    .getByRole("region", { name: "Watch" })
    .getByText("Every 90 minutes")
    .waitFor();
  assert.deepEqual(
    { ...stored() },
    {
      instruction: "Check the mailing list",
      intervalMinutes: 90,
    },
  );

  await page
    .getByLabel("Instruction")
    .fill("Check the mailing list and digest it");
  await page.getByRole("button", { name: "Save" }).click();
  await until(
    () => stored().instruction === "Check the mailing list and digest it",
  );
  assert.equal(stored().intervalMinutes, 90);
  // A read still in flight at teardown would otherwise fail on its disposed response.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a watch shows its last run and quiet streak in Automations, and its recent activity on its page", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the build queue");
  await until(() => f.runtime.turns === 1);
  f.runtime.reply(1, "Watching.");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the build queue",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  // The first run asks a decision and stays pending; the next two are quiet.
  for (let turn = 2; turn <= 4; turn++) {
    // Due now, at a slot of its own each time.
    f.db.prepare("UPDATE watches SET nextDueAt = ?").run(turn);
    f.service.watches.tick();
    await until(() => f.runtime.turns === turn);
    if (turn === 2)
      assert.equal(
        f.runtime.ask(turn, { question: "Clear the queue?" }).success,
        true,
      );
    f.runtime.reply(turn, "Queue is fine.");
    await until(
      () =>
        !f.db
          .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
          .get(),
    );
  }
  await page.goto(`${web.origin}/automations`);
  const row = page.getByRole("list", { name: "Watches" }).getByRole("listitem");
  await row.getByText("Last run: Quiet,").waitFor();
  await row.getByText("2 quiet runs in a row").waitFor();

  await row.getByRole("link", { name: "Check the build queue" }).click();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  assert.equal(
    new URL(page.url()).pathname,
    `/automations/${response.watch.id}`,
  );
  const activity = page.getByRole("region", { name: "Recent activity" });
  await activity.getByRole("columnheader", { name: "Last 14 days" }).waitFor();
  await activity.getByRole("columnheader", { name: "Last 30 days" }).waitFor();
  await activity.getByRole("row", { name: "Runs 3 3" }).waitFor();
  await activity.getByRole("row", { name: "Decisions raised 1 1" }).waitFor();
  await activity.getByRole("row", { name: "Unanswered 1 1" }).waitFor();
  await activity.getByRole("row", { name: /^Run time / }).waitFor();
  await page
    .getByRole("list", { name: "Runs" })
    .getByText(/^Took \d+ s$/)
    .first()
    .waitFor();
});

test("a home thread with a persistent watch gap shows it on its Inbox row, linked to the watch", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the status page");
  await until(() => f.runtime.turns === 1);
  f.runtime.reply(1, "Watching.");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the status page",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  // Three runs fail in a row.
  for (let turn = 2; turn <= 4; turn++) {
    // Due now, at a slot of its own each time.
    f.db.prepare("UPDATE watches SET nextDueAt = ?").run(turn);
    f.service.watches.tick();
    await until(() => f.runtime.turns === turn);
    f.runtime.complete(turn, "failed");
    await until(
      () =>
        !f.db
          .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
          .get(),
    );
  }
  await page.goto(`${web.origin}/threads`);
  const row = page
    .getByRole("list", { name: "Recent" })
    .getByRole("listitem")
    .filter({ hasText: "Watch the status page" });
  await row.getByRole("link", { name: "Watch not succeeding" }).click();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  assert.equal(
    new URL(page.url()).pathname,
    `/automations/${response.watch.id}`,
  );
  await page.getByText("This watch hasn't succeeded since").waitFor();
});

test("an archived thread a watch gap brought back to the Inbox offers Archive, which hides it again", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the certificates");
  await start(f, "Another subject");
  await until(() => f.runtime.turns === 2);
  f.runtime.reply(1, "Watching.");
  f.runtime.reply(2, "Noted.");
  await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the certificates",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  await f.service.assistant.threadCommand(
    home,
    "archive",
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  // A persistent gap that began after the archive returns the thread to the Inbox.
  const { archivedAt } = f.db
    .prepare("SELECT archivedAt FROM threads WHERE id = ?")
    .get(home) as { archivedAt: number };
  f.db.prepare("UPDATE watches SET gapSince = ?").run(archivedAt + 1);
  await until(() => Date.now() > archivedAt + 1);
  await page.goto(`${web.origin}/threads/${home}`);
  const row = page
    .getByRole("list", { name: "Recent" })
    .getByRole("listitem")
    .filter({ hasText: "Watch the certificates" });
  await row.waitFor();
  const attention = page.getByRole("region", { name: "Thread attention" });
  await attention.getByRole("button", { name: "Restore" }).waitFor();
  const archive = attention.getByRole("button", { name: "Archive" });
  await archive.click();
  await archive.waitFor({ state: "detached" });
  await attention.getByRole("button", { name: "Restore" }).waitFor();
  await page.getByRole("link", { name: "Threads" }).click();
  await page
    .getByRole("list", { name: "Recent" })
    .getByRole("listitem")
    .filter({ hasText: "Another subject" })
    .waitFor();
  await row.waitFor({ state: "detached" });
});

test("a thread names its watch runs apart from its requests, and a request link added there binds to its own latest request", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the build farm");
  await start(f, "Capacity notes");
  await until(() => f.runtime.turns === 2);
  f.runtime.reply(1, "Watching.");
  f.runtime.reply(2, "Noted.");
  await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the build farm",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  // The watch runs now, and its run is still going: its task is the thread's latest.
  f.db.prepare("UPDATE watches SET nextDueAt = 1").run();
  f.service.watches.tick();
  await until(() => f.runtime.turns === 3);
  await page.goto(`${web.origin}/threads/${home}`);
  const tasks = page.getByRole("region", { name: "Tasks" });
  await tasks.getByRole("heading", { name: "Task 1" }).waitFor();
  await tasks.getByRole("heading", { name: "Watch run" }).waitFor();

  const context = page.getByRole("region", { name: "Context" });
  await context.getByLabel("Add a thread").selectOption("Capacity notes");
  await context.getByText("For Task 1 only.").waitFor();
  await context.getByRole("button", { name: "Add" }).click();
  await context
    .getByRole("list", { name: "Linked threads" })
    .getByText("This request only")
    .waitFor();
  const [first] = f.db
    .prepare("SELECT id FROM tasks WHERE threadId = ? ORDER BY rowid")
    .all(home) as { id: string }[];
  assert.deepEqual(
    (
      f.db.prepare("SELECT taskId FROM context_links").all() as {
        taskId: string;
      }[]
    ).map((row) => row.taskId),
    [first?.id],
  );
});

test("a watch lists the threads its home thread keeps, and removes one for itself only, then restores it", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the supplier invoices");
  const budget = await start(f, "Household budget");
  await f.service.assistant.link(
    home,
    { commandId: randomUUID(), threadId: budget, lifetime: "thread" },
    f.service.access(),
    () => {},
  );
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the invoices",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  await page.goto(`${web.origin}/automations/${response.watch.id}`);
  const inherited = page
    .getByRole("list", { name: "Threads from the home thread" })
    .getByRole("listitem");
  await inherited.getByText("Kept by the home thread").waitFor();
  await inherited
    .getByRole("button", { name: "Remove Household budget for this watch" })
    .click();
  await inherited.getByText("Removed for this watch").waitFor();
  await inherited
    .getByRole("button", { name: "Restore Household budget for this watch" })
    .click();
  await inherited.getByText("Kept by the home thread").waitFor();
  assert.equal(
    (
      f.db
        .prepare(
          "SELECT count(*) AS n FROM watch_link_exclusions WHERE restoredAt IS NOT NULL",
        )
        .get() as { n: number }
    ).n,
    1,
  );
});

test("a watch shows the usage its runtime reported per run and in its recent activity, and nothing when none was reported", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  const home = await start(f, "Watch the nightly build");
  await until(() => f.runtime.turns === 1);
  f.runtime.reply(1, "Watching.");
  const { response } = await f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: home,
      instruction: "Check the nightly build",
      intervalMinutes: 60,
    },
    f.service.access(),
    () => {},
  );
  const run = async (turn: number) => {
    f.db.prepare("UPDATE watches SET nextDueAt = ?").run(turn);
    f.service.watches.tick();
    await until(() => f.runtime.turns === turn);
    if (turn === 3)
      f.runtime.usage(turn, {
        inputTokens: 900,
        outputTokens: 300,
        cachedInputTokens: 600,
        costUsd: 0.42,
      });
    f.runtime.reply(turn, "Build is green.");
    await until(
      () =>
        !f.db
          .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
          .get(),
    );
  };
  const runs = page.getByRole("list", { name: "Runs" });
  const activity = page.getByRole("region", { name: "Recent activity" });

  await run(2);
  await page.goto(`${web.origin}/automations/${response.watch.id}`);
  await runs.getByText(/^Took /).waitFor();
  assert.equal(await runs.getByText(/^Used /).count(), 0);
  assert.equal(await activity.getByRole("row", { name: /^Usage / }).count(), 0);

  await run(3);
  await page.reload();
  await runs
    .getByText("Used 900 tokens in (600 cached), 300 out, $0.42", {
      exact: true,
    })
    .waitFor();
  assert.equal(await runs.getByText(/^Used /).count(), 1);
  await activity
    .getByRole("row", {
      name: "Usage 900 tokens in (600 cached), 300 out, $0.42 900 tokens in (600 cached), 300 out, $0.42",
    })
    .waitFor();
});

test("a bundled starter is previewed, then imported paused and opened", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Automations" })
    .click();
  const section = page.getByRole("region", { name: "Import a watch" });
  await section.getByRole("button", { name: "PR and review nudge" }).click();
  await section.getByRole("button", { name: "Preview" }).click();
  const preview = section.getByRole("form", { name: "Preview" });
  await preview.getByText("Every hour").waitFor();
  await preview.getByText("Needs: gh").waitFor();
  // The fixture's config.json allows no domains, so both GitHub hosts are named.
  await preview
    .getByText(
      "Its runs need api.github.com, github.com. Add them to network.allowedDomains in config.json",
    )
    .waitFor();
  await preview.getByText("pull requests I opened").waitFor();
  assert.equal(await preview.getByLabel("Start paused").isChecked(), true);

  // Choosing Active never carries over to the next file.
  await preview.getByLabel("Start active").check();
  await section.getByRole("button", { name: "PR and review nudge" }).click();
  await section.getByRole("button", { name: "Preview" }).click();
  assert.equal(await preview.getByLabel("Start paused").isChecked(), true);

  await preview.getByRole("button", { name: "Import watch" }).click();
  await page.getByRole("heading", { level: 1, name: "Watch" }).waitFor();
  const summary = page.getByRole("region", { name: "Watch" });
  await summary.getByText("Paused", { exact: true }).waitFor();
  const [stored] = f.db
    .prepare(
      "SELECT w.id, w.state, t.title FROM watches w JOIN threads t ON t.id = w.homeThreadId",
    )
    .all() as { id: string; state: string; title: string }[];
  assert.equal(stored?.state, "paused");
  assert.equal(stored?.title, "PR and review nudge");
  assert.equal(new URL(page.url()).pathname, `/automations/${stored?.id}`);

  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Automations" })
    .click();
  const row = page.getByRole("list", { name: "Watches" }).getByRole("listitem");
  await row.getByText("Paused", { exact: true }).waitFor();
  await row.getByText("Every hour").waitFor();
});

test("a refused file shows the refusal naming its field", async (t, browser) => {
  const { page } = await signedInPage(t, browser);
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Automations" })
    .click();
  const section = page.getByRole("region", { name: "Import a watch" });
  await section
    .getByLabel("Or paste its text")
    .fill("---\nintervalMinutes: 60\n---\n\nDo it.\n");
  await section.getByRole("button", { name: "Preview" }).click();
  await section.getByRole("alert").getByText(/name/).waitFor();
});
