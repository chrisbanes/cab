import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { browserTest as test, type Fixture, signedInPage } from "./fixtures.js";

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
  await row.getByText("No runs yet").waitFor();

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
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Keep watch",
  );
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
