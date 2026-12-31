import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator } from "playwright";
import {
  cleanup,
  browserTest as test,
  createFixture,
  fakeMcpClients,
  recordingPush,
  signedInPage,
  signIn,
  until,
} from "./fixtures.js";

test("Connect agent sets up an agent on this machine only after confirming, and shows another machine's token once", async (t, browser) => {
  const home = await mkdtemp(join(tmpdir(), "cab-host-home-"));
  const bin = await mkdtemp(join(tmpdir(), "cab-host-bin-"));
  cleanup(t, () => rm(home, { recursive: true, force: true }));
  cleanup(t, () => rm(bin, { recursive: true, force: true }));
  await fakeMcpClients(bin);
  const f = await createFixture(t, undefined, undefined, undefined, {
    home,
    resolve: async (name) => {
      await access(join(bin, name));
      return join(bin, name);
    },
  });
  const web = await f.startWeb();
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/settings");
  const calls = () =>
    readFile(join(home, "client-calls.log"), "utf8").catch(() => "");
  const agents = page.getByRole("region", { name: "Connected agents" });
  const opener = agents.getByRole("button", { name: "Connect agent" });
  const connect = page.getByRole("dialog", { name: "Connect agent" });
  const focused = (name: string) =>
    until(() =>
      page.evaluate(
        (label) =>
          document.activeElement?.getAttribute("aria-label") === label ||
          document.activeElement?.textContent === label,
        name,
      ),
    );
  const rows = agents
    .getByRole("list", { name: "Credentials" })
    .getByRole("listitem");

  // This machine: a confirmation naming the command and files, with Cancel focused first.
  await opener.click();
  await until(() =>
    connect
      .getByRole("heading", { name: "Connect agent" })
      .evaluate((el) => el === document.activeElement),
  );
  await connect.getByLabel("Agent").selectOption({ label: "Codex" });
  await connect.getByLabel("Where it runs").selectOption("host");
  await connect.getByRole("button", { name: "Connect agent" }).click();
  let dialog = page.getByRole("dialog", {
    name: "Connect Codex on this machine?",
  });
  await dialog.getByText(/codex mcp add .* token file/).waitFor();
  assert.equal(
    await dialog
      .getByRole("button", { name: "Cancel" })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await calls(), "");
  assert.deepEqual(f.service.credentials.list(), []);
  // Back on the form as it was; Escape closes that too, to what opened it.
  assert.equal(await connect.getByLabel("Agent").inputValue(), "codex");
  await page.keyboard.press("Escape");
  await connect.waitFor({ state: "detached" });
  await focused("Connect agent");
  await opener.click();
  await connect.getByLabel("Agent").selectOption({ label: "Codex" });

  await connect.getByRole("button", { name: "Connect agent" }).click();
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  // What it did takes the form's place in the dialog.
  const connected = page.getByRole("dialog", {
    name: "Codex is connected on this machine.",
  });
  await connected
    .getByRole("list", { name: "Steps" })
    .getByText(/^Added cab in Codex: /)
    .waitFor();
  assert.match(await calls(), /"mcp","add","cab"/);
  await connected.getByRole("button", { name: "Done" }).click();
  await focused("Connect agent");
  const hosted = rows.filter({ hasText: "This machine" });
  await hosted.getByText("Never used", { exact: true }).waitFor();
  await hosted.getByRole("button", { name: "More for Codex" }).click();
  // Revoke stays beside Disconnect, for when cab can't run the agent to disconnect it.
  await hosted.getByRole("button", { name: "Revoke Codex" }).waitFor();

  await hosted
    .getByRole("button", { name: "Disconnect Codex on this machine" })
    .click();
  dialog = page.getByRole("dialog", {
    name: "Disconnect Codex on this machine?",
  });
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  const disconnected = page.getByRole("dialog", {
    name: "Codex is disconnected on this machine.",
  });
  await disconnected.waitFor();
  assert.equal(f.service.credentials.list()[0]?.state, "revoked");
  await disconnected.getByRole("button", { name: "Done" }).click();
  // The Disconnect button left with the connection, so focus is on its row.
  await focused("More for Codex");

  // Another machine: the token once, with the command for this page's origin.
  await opener.click();
  await connect.getByLabel("Agent").selectOption({ label: "Claude Code" });
  await connect.getByLabel("Where it runs").selectOption("remote");
  await connect.getByRole("button", { name: "Connect agent" }).click();
  const shownOnce = page.getByRole("dialog", {
    name: "Claude Code: connect it on the other machine",
  });
  await shownOnce.waitFor();
  const remote = f.service.credentials.list().find((c) => c.state === "active");
  assert.equal(remote?.name, "Claude Code");
  assert.equal(remote.scope, "read-write");
  const token = (await shownOnce.locator("pre").first().textContent()) ?? "";
  assert.match(token, new RegExp(`^ens_${remote.id}_`));
  await shownOnce
    .getByText(
      `cab-assistant connect claude --url ${web.origin} --token-stdin`,
      { exact: true },
    )
    .waitFor();
  await shownOnce.getByRole("button", { name: "Done" }).click();
  const away = rows.filter({ hasText: "Another machine" });
  await away.getByText("Claude Code", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));
  await page.reload();
  await away.getByText("Never used", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));

  // Disconnecting it revokes the credential and gives the command for that machine.
  await away.getByRole("button", { name: "More for Claude Code" }).click();
  await away.getByRole("button", { name: "Disconnect Claude Code" }).click();
  await page
    .getByRole("dialog", { name: "Disconnect Claude Code on its machine?" })
    .getByRole("button", { name: "Revoke and disconnect" })
    .click();
  await page
    .getByRole("dialog", { name: /^Claude Code's credential is revoked/ })
    .getByText("cab-assistant disconnect claude", { exact: true })
    .waitFor();
  assert.equal(
    f.service.credentials.list().find((c) => c.id === remote.id)?.state,
    "revoked",
  );
});

test("a credential issued in Settings shows its token and setup once, then is listed without it and revoked", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await f.configure({
    agent: { runtime: "claude" },
    attention: { vapidSubject: "mailto:operator@example.com" },
  });
  await page.reload();
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { name: "Settings", level: 1 }).waitFor();
  const agents = page.getByRole("region", { name: "Connected agents" });
  await agents.getByText("No credentials yet.").waitFor();
  // One alerts control on the page: Settings' own, not the top bar's bell too.
  await page
    .getByRole("region", { name: "Notifications" })
    .getByRole("button", { name: "Turn on alerts" })
    .waitFor();
  assert.equal(await page.getByRole("button", { name: /alerts/i }).count(), 1);

  await agents.getByRole("button", { name: "Issue credential" }).click();
  const issue = page.getByRole("dialog", { name: "Issue credential" });
  await issue.getByLabel("Name").fill("Claude Code on laptop");
  await issue.getByLabel("Access").selectOption("read-write");
  await issue.getByRole("button", { name: "Issue credential" }).click();
  const issued = page.getByRole("dialog", {
    name: "Claude Code on laptop: copy its token now",
  });
  const heading = issued.getByRole("heading", { level: 2 });
  await heading.waitFor();
  assert.equal(
    await heading.evaluate((el) => el === document.activeElement),
    true,
  );
  const [credential] = f.service.credentials.list();
  assert.ok(credential);
  const token = (await issued.locator("pre").first().textContent()) ?? "";
  assert.match(token, new RegExp(`^ens_${credential.id}_`));
  await issued
    .getByText(join(f.dataDir, "tokens", `${credential.id}.token`), {
      exact: true,
    })
    .waitFor();
  await issued.getByText(/^claude mcp add --scope user cab -- /).waitFor();
  await issued.getByText(/^\[mcp_servers\.cab\]/).waitFor();

  // Escape can't lose the token. Done forgets it: it is shown nowhere again.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  assert.ok(await heading.isVisible());
  await issued.getByRole("button", { name: "Done" }).click();
  const row = agents
    .getByRole("list", { name: "Credentials" })
    .getByRole("listitem");
  await row.getByText("Claude Code on laptop", { exact: true }).waitFor();
  await row.getByText("Never used", { exact: true }).waitFor();
  await row.getByText("Read and write · No sources", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));
  await page.reload();
  await row.getByText("Never used", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));

  // The row folds open from the keyboard. Revoking asks first, with keeping it focused.
  const more = row.getByRole("button", {
    name: "More for Claude Code on laptop",
  });
  assert.equal(await row.getByText(/^Issued /).isVisible(), false);
  await more.press("Enter");
  assert.equal(await more.getAttribute("aria-expanded"), "true");
  await row.getByText(/^Issued /).waitFor();
  await row
    .getByRole("button", { name: "Revoke Claude Code on laptop" })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Revoke Claude Code on laptop?",
  });
  await dialog.getByText("This can't be undone", { exact: false }).waitFor();
  assert.equal(
    await dialog
      .getByRole("button", { name: "Keep credential" })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  await dialog.getByRole("button", { name: "Revoke", exact: true }).click();
  await row.getByText("Revoked", { exact: true }).waitFor();
  assert.equal(await row.getByRole("button", { name: /Revoke/ }).count(), 0);
  assert.equal(f.service.credentials.list()[0]?.state, "revoked");
});

test("a revoke that fails while Issue credential is open says so there, and still once it closes", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  f.service.credentials.issue({ name: "T3", scope: "read-write" });
  let fail = () => {};
  const failing = new Promise<void>((resolve) => {
    fail = resolve;
  });
  await page.route(/\/credentials\/[^/]+\/revoke$/, async (route) => {
    await failing;
    await route.abort();
  });
  await page.getByRole("link", { name: "Settings" }).click();
  const agents = page.getByRole("region", { name: "Connected agents" });
  await agents.getByRole("button", { name: "More for T3" }).click();
  await agents.getByRole("button", { name: "Revoke T3" }).click();
  await page
    .getByRole("dialog", { name: "Revoke T3?" })
    .getByRole("button", { name: "Revoke", exact: true })
    .click();
  await agents.getByRole("button", { name: "Issue credential" }).click();
  const issue = page.getByRole("dialog", { name: "Issue credential" });
  await issue.getByLabel("Name").fill("Laptop");
  // No token is issued that the outcome could then replace.
  const submit = issue.getByRole("button", { name: "Issue credential" });
  assert.ok(await submit.isDisabled());
  fail();
  const why = "Couldn't revoke. Try again.";
  await issue.getByRole("alert").getByText(why).waitFor();
  assert.equal(await issue.getByLabel("Name").inputValue(), "Laptop");
  assert.ok(await submit.isEnabled());
  await issue.getByRole("button", { name: "Cancel" }).click();
  await issue.waitFor({ state: "detached" });
  await agents.getByRole("alert").getByText(why).waitFor();
});

test("check-ins saved in Settings reach config.json, a refused save keeps the input, and the page fits a phone", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser, "/settings");
  await page.setViewportSize({ width: 390, height: 844 });
  const section = page.getByRole("region", { name: "Check-ins" });
  await section.getByRole("heading", { name: "No check-in times" }).waitFor();
  const edit = section.getByRole("button", { name: "Edit check-ins" });
  const focused = (locator: Locator) =>
    until(() => locator.evaluate((el) => el === document.activeElement));

  // Opened, the first time has focus, and so does each one added.
  await edit.click();
  const weekday = (n: number) =>
    section.getByLabel(`Weekday check-in ${n}`, { exact: true });
  await focused(weekday(1));
  await weekday(1).fill("17:30");
  const add = section.getByRole("button", { name: "Add weekday time" });
  await add.click();
  await focused(weekday(2));
  await weekday(2).fill("17:30");
  await add.click();
  await weekday(3).fill("09:00");
  const save = section.getByRole("button", { name: "Save check-ins" });
  await save.click();
  await section
    .getByRole("alert")
    .getByText(/listed once/)
    .waitFor();
  assert.equal(await weekday(2).inputValue(), "17:30");

  await section
    .getByRole("button", { name: "Remove weekday check-in 2" })
    .click();
  await focused(add);
  await section.getByLabel("Weekends").selectOption("custom");
  // Their own times need one: removing the last empties it, and it can't be saved empty.
  const weekend = (n: number) =>
    section.getByLabel(`Weekend check-in ${n}`, { exact: true });
  const removeFirst = section.getByRole("button", {
    name: "Remove weekend check-in 1",
  });
  await weekend(1).fill("10:00");
  await removeFirst.click();
  assert.equal(await weekend(1).inputValue(), "");
  await save.click();
  await focused(weekend(1));
  // Each time stays its own field after the times were hidden and shown again.
  const addWeekend = section.getByRole("button", { name: "Add weekend time" });
  await weekend(1).fill("10:00");
  await addWeekend.click();
  await weekend(2).fill("14:00");
  await removeFirst.click();
  await section.getByLabel("Weekends").selectOption("same");
  await section.getByLabel("Weekends").selectOption("custom");
  await addWeekend.click();
  await weekend(2).fill("16:00");
  assert.equal(await weekend(1).inputValue(), "14:00");
  await removeFirst.click();
  await weekend(1).fill("10:00");
  const zone = section.getByLabel("Time zone");
  assert.equal(await zone.inputValue(), "");
  await zone.selectOption("Europe/London");
  await save.click();
  // Closed again, in the order of the day.
  await section
    .getByRole("heading", { name: "Weekdays 09:00, 17:30" })
    .waitFor();
  await section
    .getByText("Weekends 10:00 · Europe/London", { exact: true })
    .waitFor();
  await focused(edit);
  const config = JSON.parse(
    await readFile(join(f.dataDir, "config.json"), "utf8"),
  );
  assert.deepEqual(config.attention.checkIns, {
    weekdays: ["09:00", "17:30"],
    weekends: ["10:00"],
    timeZone: "Europe/London",
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
  );

  // Saved but not read back, the row and the next edit still have what was saved.
  await page.route("**/settings/check-ins", (route) =>
    route.request().method() === "GET" ? route.abort() : route.continue(),
  );
  await edit.click();
  await weekday(2).fill("18:00");
  await save.click();
  await section
    .getByRole("heading", { name: "Weekdays 09:00, 18:00" })
    .waitFor();
  await edit.click();
  assert.equal(await weekday(2).inputValue(), "18:00");
  await section.getByRole("button", { name: "Cancel" }).click();
  await page.unroute("**/settings/check-ins");

  // Cancel drops an edit.
  await edit.click();
  await weekday(1).fill("08:00");
  await section.getByRole("button", { name: "Cancel" }).click();
  await edit.click();
  assert.equal(await weekday(1).inputValue(), "09:00");
  await section.getByRole("button", { name: "Clear check-ins" }).click();
  await section.getByRole("heading", { name: "No check-in times" }).waitFor();
  assert.equal(
    JSON.parse(await readFile(join(f.dataDir, "config.json"), "utf8"))
      .attention,
    undefined,
  );
});

test("without attention.vapidSubject only Settings explains how to enable alerts, and no page offers them or asks for permission", async (t, browser) => {
  const { page } = await signedInPage(t, browser);
  await page.addInitScript(() => {
    const ask = Notification.requestPermission.bind(Notification);
    Notification.requestPermission = () => {
      sessionStorage.setItem("permission-requested", "1");
      return ask();
    };
  });
  const keyRead = page.waitForResponse("**/api/assistant/v1/push/key");
  await page.reload();
  const notice =
    "Alerts need a contact address: set attention.vapidSubject in config.json to a mailto: or https: URI.";
  // On Today, once the shell has read that cab can't push, it offers no bell and leaves the
  // setup to Settings.
  await keyRead;
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  assert.equal(await page.getByText(notice).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Alerts", exact: true }).count(),
    0,
  );
  await page.getByRole("link", { name: "Settings" }).click();
  await page
    .getByRole("region", { name: "Notifications" })
    .getByRole("status")
    .filter({ hasText: notice })
    .waitFor();
  assert.equal(await page.getByRole("button", { name: /alerts/ }).count(), 0);
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("permission-requested")),
    null,
  );
});

test("a credential's delivery changes from its row in Settings and stays chosen after a reload", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  f.service.credentials.issue({ name: "T3", scope: "read-write" });
  await page.getByRole("link", { name: "Settings" }).click();
  const row = page
    .getByRole("region", { name: "Connected agents" })
    .getByRole("list", { name: "Credentials" })
    .getByRole("listitem");
  const delivery = row.getByLabel("Delivery for T3");
  assert.equal(await delivery.inputValue(), "time-sensitive");
  await delivery.focus();
  await delivery.selectOption({ label: "Muted" });
  await until(() => f.service.credentials.list()[0]?.delivery === "muted");
  // Saved and read back, the select keeps focus for the next change.
  await until(
    async () => (await delivery.getAttribute("aria-busy")) === "false",
  );
  assert.equal(
    await delivery.evaluate((el) => el === document.activeElement),
    true,
  );
  await page.reload();
  assert.equal(await row.getByLabel("Delivery for T3").inputValue(), "muted");

  // Its interruptions and sources are in the row once it folds open.
  await row.getByRole("button", { name: "More for T3" }).click();
  await row.getByText("No interruptions yet.", { exact: true }).waitFor();
  await row
    .getByRole("group", { name: "Sources T3 may name" })
    .getByRole("checkbox", { name: "GitHub" })
    .check();
  await row.getByRole("button", { name: "Save sources" }).click();
  await row.getByText("Read and write · GitHub", { exact: true }).waitFor();
  assert.deepEqual(f.service.credentials.list()[0]?.apps, ["github"]);

  // A choice that couldn't be saved goes back, and says why under the row, not in its control.
  await page.route(/\/credentials\/[^/]+\/delivery$/, (route) => route.abort());
  await delivery.selectOption("time-sensitive");
  const why = row.getByRole("alert");
  await why.getByText("Couldn't save its delivery. Try again.").waitFor();
  await until(async () => (await delivery.inputValue()) === "muted");
  const [select, alert] = [
    await delivery.boundingBox(),
    await why.boundingBox(),
  ];
  assert.ok(select && alert && alert.width > 2 * select.width);
  assert.ok(alert.y >= select.y + select.height);
});

test("Settings lists every browser with alerts on, marks this one, and turns another off", async (t, browser) => {
  const f = await createFixture(t, {
    agent: { runtime: "claude" },
    attention: { vapidSubject: "mailto:operator@example.com" },
  });
  const web = await f.startWeb();
  const push = recordingPush();
  const own = push.subscription();
  const lost = push.subscription("https://web.push.apple.com/lost-phone");
  for (const subscription of [own, lost])
    f.service.assistant.subscribe(subscription, () => {});
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  t.after(() => context.close());
  await context.addInitScript((endpoint) => {
    const subscription = { endpoint };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: async () => ({
          pushManager: { getSubscription: async () => subscription },
        }),
      },
    });
  }, own.endpoint);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/settings");
  const section = page.getByRole("region", { name: "Notifications" });
  await section.getByText(/^Google · turned on/).waitFor();
  // This browser has its own row and control, above the others.
  const rows = section
    .getByRole("list", { name: "Other browsers with alerts on" })
    .getByRole("listitem");
  assert.equal(await rows.count(), 1);
  await section.getByRole("button", { name: "Turn off alerts" }).waitFor();

  const other = rows.filter({ hasText: "Apple" });
  await other.getByRole("button", { name: /^Turn off Apple/ }).click();
  await other.waitFor({ state: "detached" });
  assert.equal(
    await section
      .getByRole("heading", { name: "Notifications" })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  assert.deepEqual(
    f.db
      .prepare(
        "SELECT endpoint FROM push_subscriptions WHERE revokedAt IS NULL",
      )
      .all()
      .map((row) => row.endpoint),
    [own.endpoint],
  );
});

test("a slow alerts check started before Turn off alerts doesn't show alerts on again", async (t, browser) => {
  const f = await createFixture(t, {
    agent: { runtime: "claude" },
    attention: { vapidSubject: "mailto:operator@example.com" },
  });
  const web = await f.startWeb();
  const push = recordingPush();
  const own = push.subscription();
  const other = push.subscription("https://web.push.apple.com/other");
  for (const subscription of [own, other])
    f.service.assistant.subscribe(subscription, () => {});
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((endpoint) => {
    let subscribed = true;
    const subscription = {
      endpoint,
      unsubscribe: async () => {
        subscribed = false;
        return true;
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: async () => ({
          pushManager: {
            getSubscription: async () => (subscribed ? subscription : null),
          },
        }),
      },
    });
  }, own.endpoint);
  await signIn(page, web, "/settings");
  const section = page.getByRole("region", { name: "Notifications" });
  await section.getByText("Alerts on", { exact: true }).waitFor();

  // The recheck's reply is read while this browser is still on, then held.
  let hold = () => {};
  const held = new Promise<void>((resolve) => {
    hold = resolve;
  });
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/push\/subscriptions\/status$/, async (route) => {
    const response = await route.fetch();
    hold();
    await released;
    await route.fulfill({ response });
  });
  await section.getByRole("button", { name: /^Turn off Apple/ }).click();
  await held;
  await section.getByRole("button", { name: "Turn off alerts" }).click();
  await section.getByText("Alerts off", { exact: true }).waitFor();

  const late = page.waitForResponse(/\/push\/subscriptions\/status$/);
  release();
  await (await late).finished();
  // Nothing marks an ignored reply, so give the page a moment to act on it.
  await page.waitForTimeout(200);
  assert.equal(
    await section.getByText("Alerts off", { exact: true }).count(),
    1,
  );
});

test("a browser that can't take alerts still lists the others and turns one off", async (t, browser) => {
  const { f, web } = await signedInPage(t, browser);
  await f.configure({
    agent: { runtime: "claude" },
    attention: { vapidSubject: "mailto:operator@example.com" },
  });
  f.service.assistant.subscribe(recordingPush().subscription(), () => {});
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "PushManager");
  });
  await signIn(page, web, "/settings");
  const section = page.getByRole("region", { name: "Notifications" });
  await section.getByText(/^Alerts aren't available in this browser/).waitFor();
  await section.getByRole("button", { name: /^Turn off Google/ }).click();
  await section.getByText("No browser has alerts on.").waitFor();
});

test("a failed Turn off says so only while the browser is still listed, and an unmarked row that was this browser shows alerts stopped", async (t, browser) => {
  const f = await createFixture(t, {
    agent: { runtime: "claude" },
    attention: { vapidSubject: "mailto:operator@example.com" },
  });
  const web = await f.startWeb();
  const push = recordingPush();
  const own = push.subscription();
  const other = push.subscription("https://web.push.apple.com/other");
  for (const subscription of [own, other])
    f.service.assistant.subscribe(subscription, () => {});
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.addInitScript((endpoint) => {
    // The list's lookup comes first and fails, so this browser's row isn't marked.
    let lookups = 0;
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        getRegistration: async () => {
          if (lookups++ === 0) throw new Error("Lookup failed");
          return {
            pushManager: { getSubscription: async () => ({ endpoint }) },
          };
        },
      },
    });
  }, own.endpoint);
  // The first request is applied but its answer is lost; the second never arrives.
  let requests = 0;
  await page.route(/\/push\/subscriptions\/[^/]+\/revoke$/, async (route) => {
    if (requests++ === 0) await route.fetch();
    await route.abort();
  });
  await signIn(page, web, "/settings");
  const section = page.getByRole("region", { name: "Notifications" });
  await section.getByText("Alerts on", { exact: true }).waitFor();
  const failure = section.getByText(/^Couldn't turn alerts off/);
  const google = section.getByRole("button", { name: /^Turn off Google/ });
  await google.click();
  await google.waitFor({ state: "detached" });
  await section.getByText(/^Alerts stopped for this browser/).waitFor();
  assert.equal(await failure.count(), 0);

  await section.getByRole("button", { name: /^Turn off Apple/ }).click();
  await failure.waitFor();
  assert.equal(await section.getByRole("listitem").count(), 1);
});

test("on a phone Settings' dialogs are sheets at the bottom edge, and the page and an open row fit its width", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser);
  await page.setViewportSize({ width: 390, height: 844 });
  f.service.credentials.issue({ name: "a".repeat(64), scope: "read-write" });
  await page.goto(`${new URL(page.url()).origin}/settings`);
  const fits = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
  await page.getByRole("button", { name: /^More for a/ }).click();
  assert.ok(await fits());
  for (const name of ["Connect agent", "Issue credential", "Add repository"]) {
    await page.getByRole("button", { name }).click();
    const sheet = page.locator("dialog.form-dialog");
    const box = await sheet.boundingBox();
    assert.deepEqual(
      box && [box.x, box.width, box.y + box.height],
      [0, 390, 844],
    );
    assert.ok(await fits());
    await sheet.getByRole("button", { name: "Close" }).click();
    await sheet.waitFor({ state: "detached" });
  }
});

test("Sign out everywhere asks first, keeps this page signed in and shows sign-in on another one", async (t, browser) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const open = async () => {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(5000);
    await signIn(page, web, "/settings");
    return page;
  };
  const here = await open();
  const there = await open();
  const section = here.getByRole("region", { name: "Sign-ins" });
  const opener = section.getByRole("button", { name: "Sign out everywhere" });
  const dialog = here.getByRole("dialog", { name: "Sign out everywhere?" });

  await opener.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await opener.click();
  await dialog.getByRole("button", { name: "Sign out everywhere" }).click();
  await section.getByRole("status").waitFor();
  assert.equal(
    await opener.evaluate((el) => el === document.activeElement),
    true,
  );
  // Left alone, the other page learns of it when its ended change stream is refused.
  await there.getByLabel("Password").waitFor({ timeout: 15_000 });
  await here.reload();
  await opener.waitFor();
});
