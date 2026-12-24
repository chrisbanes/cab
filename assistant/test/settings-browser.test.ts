import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
  t.after(() => rm(home, { recursive: true, force: true }));
  t.after(() => rm(bin, { recursive: true, force: true }));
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
  const connect = agents.getByRole("form", { name: "Connect agent" });
  const rows = agents
    .getByRole("list", { name: "Credentials" })
    .getByRole("listitem");

  // This machine: a confirmation naming the command and files, with Cancel focused first.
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

  await connect.getByRole("button", { name: "Connect agent" }).click();
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await agents
    .getByRole("heading", { name: "Codex is connected on this machine." })
    .waitFor();
  await agents
    .getByRole("list", { name: "Steps" })
    .getByText(/^Added cab in Codex: /)
    .waitFor();
  assert.match(await calls(), /"mcp","add","cab"/);
  await agents.getByRole("button", { name: "Done" }).click();
  const hosted = rows.filter({ hasText: "On this machine" });
  await hosted.getByText("Never used", { exact: true }).waitFor();
  // Revoke stays beside Disconnect, for when cab can't run the agent to disconnect it.
  await hosted.getByRole("button", { name: "Revoke Codex" }).waitFor();

  await hosted
    .getByRole("button", { name: "Disconnect Codex on this machine" })
    .click();
  dialog = page.getByRole("dialog", {
    name: "Disconnect Codex on this machine?",
  });
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await agents
    .getByRole("heading", { name: "Codex is disconnected on this machine." })
    .waitFor();
  assert.equal(f.service.credentials.list()[0]?.state, "revoked");
  await agents.getByRole("button", { name: "Done" }).click();

  // Another machine: the token once, with the command for this page's origin.
  await connect.getByLabel("Agent").selectOption({ label: "Claude Code" });
  await connect.getByLabel("Where it runs").selectOption("remote");
  await connect.getByRole("button", { name: "Connect agent" }).click();
  await agents
    .getByRole("heading", {
      name: "Claude Code: connect it on the other machine",
    })
    .waitFor();
  const remote = f.service.credentials.list().find((c) => c.state === "active");
  assert.equal(remote?.name, "Claude Code");
  assert.equal(remote.scope, "read-write");
  const token = (await agents.locator("pre").first().textContent()) ?? "";
  assert.match(token, new RegExp(`^ens_${remote.id}_`));
  await agents
    .getByText(
      `cab-assistant connect claude --url ${web.origin} --token-stdin`,
      { exact: true },
    )
    .waitFor();
  await agents.getByRole("button", { name: "Done" }).click();
  const away = rows.filter({ hasText: "On another machine" });
  await away.getByText("Claude Code", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));
  await page.reload();
  await away.getByText("Never used", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));

  // Disconnecting it revokes the credential and gives the command for that machine.
  await away.getByRole("button", { name: "Disconnect Claude Code" }).click();
  await page
    .getByRole("dialog", { name: "Disconnect Claude Code on its machine?" })
    .getByRole("button", { name: "Revoke and disconnect" })
    .click();
  await agents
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

  await agents.getByLabel("Name").fill("Claude Code on laptop");
  await agents.getByLabel("Access").selectOption("read-write");
  await agents.getByRole("button", { name: "Issue credential" }).click();
  const heading = agents.getByRole("heading", {
    name: "Claude Code on laptop: copy its token now",
  });
  await heading.waitFor();
  assert.equal(
    await heading.evaluate((el) => el === document.activeElement),
    true,
  );
  const [credential] = f.service.credentials.list();
  assert.ok(credential);
  const token = (await agents.locator("pre").first().textContent()) ?? "";
  assert.match(token, new RegExp(`^ens_${credential.id}_`));
  await agents
    .getByText(join(f.dataDir, "tokens", `${credential.id}.token`), {
      exact: true,
    })
    .waitFor();
  await agents.getByText(/^claude mcp add --scope user cab -- /).waitFor();
  await agents.getByText(/^\[mcp_servers\.cab\]/).waitFor();

  // Done forgets the token: it is shown nowhere again.
  await agents.getByRole("button", { name: "Done" }).click();
  const row = agents
    .getByRole("list", { name: "Credentials" })
    .getByRole("listitem");
  await row.getByText("Claude Code on laptop", { exact: true }).waitFor();
  await row.getByText("Never used", { exact: true }).waitFor();
  await row.getByText("Read and write", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));
  await page.reload();
  await row.getByText("Never used", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));

  // Revoking asks first, with keeping it focused.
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

test("check-ins saved in Settings reach config.json, a refused save keeps the input, and the page fits a phone", async (t, browser) => {
  const { f, page } = await signedInPage(t, browser, "/settings");
  await page.setViewportSize({ width: 390, height: 844 });
  const section = page.getByRole("region", { name: "Check-ins" });
  await section.getByText("No check-in times.", { exact: false }).waitFor();

  const weekdays = section.getByLabel("Weekday times");
  await weekdays.fill("09:00, 25:00");
  await section.getByRole("button", { name: "Save check-ins" }).click();
  await section.getByRole("alert").getByText(/HH:MM/).waitFor();
  assert.equal(await weekdays.inputValue(), "09:00, 25:00");

  await weekdays.fill("09:00, 17:30");
  await section.getByLabel("Weekends").selectOption("none");
  await section.getByLabel("Time zone").fill("Europe/London");
  await section.getByRole("button", { name: "Save check-ins" }).click();
  await section
    .getByText("Weekdays 09:00, 17:30; no weekend check-ins; Europe/London.")
    .waitFor();
  const config = JSON.parse(
    await readFile(join(f.dataDir, "config.json"), "utf8"),
  );
  assert.deepEqual(config.attention.checkIns, {
    weekdays: ["09:00", "17:30"],
    weekends: [],
    timeZone: "Europe/London",
  });
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
    true,
  );

  await section.getByRole("button", { name: "Clear check-ins" }).click();
  await section.getByText("No check-in times.", { exact: false }).waitFor();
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
  await row.getByText("No interruptions yet.", { exact: true }).waitFor();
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
  const rows = section
    .getByRole("list", { name: "Browsers with alerts on" })
    .getByRole("listitem");
  const mine = rows.filter({ hasText: "This browser" });
  await mine.getByText("Google").waitFor();
  assert.equal(await rows.count(), 2);
  // This browser keeps its own control above the list.
  assert.equal(await mine.getByRole("button").count(), 0);
  await section.getByRole("button", { name: "Turn off alerts" }).waitFor();

  const other = rows.filter({ hasText: "Apple" });
  await other.getByRole("button", { name: /^Turn off Apple/ }).click();
  await other.waitFor({ state: "detached" });
  assert.equal(await rows.count(), 1);
  assert.equal(
    await section
      .getByRole("heading", { name: "Browsers with alerts on" })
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
