import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { browserTest as test, signedInPage, until } from "./fixtures.js";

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
  // One alerts control on the page: Settings' own, not the nav's too.
  await page
    .getByRole("region", { name: "Notifications" })
    .getByRole("button", { name: "Turn on alerts" })
    .waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Turn on alerts" }).count(),
    1,
  );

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
  await row.getByText("Active", { exact: true }).waitFor();
  await row.getByText("Read and write", { exact: true }).waitFor();
  assert.ok(!(await page.content()).includes(token));
  await page.reload();
  await row.getByText("Active", { exact: true }).waitFor();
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

test("without attention.vapidSubject Settings explains how to enable alerts, and no page offers them or asks for permission", async (t, browser) => {
  const { page } = await signedInPage(t, browser);
  await page.addInitScript(() => {
    const ask = Notification.requestPermission.bind(Notification);
    Notification.requestPermission = () => {
      sessionStorage.setItem("permission-requested", "1");
      return ask();
    };
  });
  await page.reload();
  const notice =
    "Alerts need a contact address: set attention.vapidSubject in config.json to a mailto: or https: URI.";
  await page.getByRole("status").filter({ hasText: notice }).waitFor();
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
