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

test("a thread added as context lasts for this request by default, and Remove takes it away for good", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await start(f, "Household budget");
  const trip = await start(f, "Plan the holiday");
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  await context.getByText("The agent uses only this thread.").waitFor();
  await context.getByText("No wiki is configured.").waitFor();

  await context.getByLabel("Add a thread").selectOption("Household budget");
  assert.equal(
    await context.getByLabel("Keep for this thread").isChecked(),
    false,
  );
  await context.getByRole("button", { name: "Add" }).click();
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Household budget" }).waitFor();
  await linked.getByText("This request only").waitFor();
  const [row] = f.db
    .prepare("SELECT id, lifetime, revokedAt FROM context_links")
    .all() as { id: string; lifetime: string; revokedAt: number | null }[];
  assert.equal(row?.lifetime, "request");

  await linked
    .getByRole("button", { name: "Remove Household budget, This request only" })
    .click();
  await linked.waitFor({ state: "detached" });
  await context.getByText("The agent uses only this thread.").waitFor();
  await page.reload();
  await page
    .getByRole("region", { name: "Context" })
    .getByText("The agent uses only this thread.")
    .waitFor();
  assert.equal(
    await page.getByRole("list", { name: "Linked threads" }).count(),
    0,
  );
  assert.notEqual(
    (
      f.db
        .prepare("SELECT revokedAt FROM context_links WHERE id = ?")
        .get(row!.id) as { revokedAt: number | null }
    ).revokedAt,
    null,
  );
});
