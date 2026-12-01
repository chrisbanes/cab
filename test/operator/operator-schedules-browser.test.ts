import assert from "node:assert/strict";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import { startSettings } from "../fixtures/operator-settings.js";

const test = browserSuite("operator-schedules-browser");

test("Settings › Schedules creates, pauses, resumes and deletes a schedule after confirming", async (_t, journey) => {
  const { f, page } = await startSettings(journey, "/settings/schedules");
  const stored = () => f.service.domain().schedules().list();
  await page.getByText("No schedules yet.").waitFor();

  await page.getByRole("button", { name: "New schedule" }).click();
  await page.getByLabel("Name").fill("Morning digest");
  await page.getByLabel("Instructions").fill("Summarise the inbox");
  await page.getByLabel(/^Time/).fill("07:30");
  for (const day of ["Sat", "Sun"])
    await page.getByLabel(day, { exact: true }).uncheck();
  await page.getByRole("button", { name: "Create schedule" }).click();
  const row = page.getByRole("article", { name: "Morning digest" });
  await row.getByText(/07:30 on weekdays/).waitFor();
  const [created] = stored();
  assert.equal(created?.timing.time, "07:30");
  assert.deepEqual(created?.timing.days, ["mon", "tue", "wed", "thu", "fri"]);
  assert.equal(
    created?.timing.timeZone,
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  );

  await row.getByRole("button", { name: "Pause Morning digest" }).click();
  await row.getByText("Paused: due times pass without a run").waitFor();
  assert.equal(stored()[0]?.paused, true);
  await row.getByRole("button", { name: "Resume Morning digest" }).click();
  await row.getByText(/^Next: /).waitFor();
  assert.equal(stored()[0]?.paused, false);

  // Delete asks first and says it can't be undone; Cancel keeps the schedule.
  await row.getByRole("button", { name: "Delete Morning digest" }).click();
  const dialog = page.getByRole("alertdialog");
  await dialog
    .getByText(/can't be undone\. The items it already created stay/)
    .waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  assert.equal(stored().length, 1);
  await row.getByRole("button", { name: "Delete Morning digest" }).click();
  await dialog.getByRole("button", { name: "Delete schedule" }).click();
  await page.getByText("No schedules yet.").waitFor();
  assert.deepEqual(stored(), []);
});
