import assert from "node:assert/strict";
import { browserTest as test, signedInPage, until } from "./fixtures.js";

// Markup in an agent's text is shown as the text it is, never rendered.
const text = "Always book <b>aisle</b> seats on trains.";

test("a standing instruction given in Today is listed in Automations, where withdrawing it keeps it as withdrawn", async (t, browser) => {
  const { f, web, page } = await signedInPage(t, browser);
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByLabel("Message").fill("Book the train");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Book the train" }).waitFor();
  await until(() => f.runtime.turns === 1);
  assert.equal(f.runtime.askStandingInstruction(1, { text }).success, true);
  const { id } = f.db.prepare("SELECT id FROM questions").get() as {
    id: string;
  };

  // The request is an ordinary decision card in Today.
  await page.goto(`${web.origin}/today`);
  const card = page.locator(`#decision-${id}`);
  await card
    .getByRole("heading", { name: "Give a standing instruction?" })
    .waitFor();
  await card.getByText(text, { exact: true }).waitFor();
  assert.equal(await card.locator("b").count(), 0);
  await card.getByRole("heading").getByRole("button").click();
  await card.getByLabel("Give it", { exact: true }).check();
  await card.getByRole("button", { name: "Answer" }).click();
  // Once the answer's 5-second Undo window ends.
  await page
    .getByText("Answer recorded. No decisions left.")
    .waitFor({ timeout: 10_000 });

  await page.goto(`${web.origin}/automations`);
  const section = page.getByRole("region", { name: "Standing instructions" });
  await section
    .getByText("cab records these; it doesn't enforce them.", { exact: false })
    .waitFor();
  const list = section.getByRole("list", { name: "Standing instructions" });
  const row = list.getByRole("listitem");
  await row.getByText(text, { exact: true }).waitFor();
  await row.getByText("Active", { exact: true }).waitFor();
  await row.getByText(/^Given by you /).waitFor();

  await row.getByRole("button", { name: `Withdraw ${text}` }).click();
  await row.getByText("Withdrawn", { exact: true }).waitFor();
  await row.getByText(/; withdrawn by you /).waitFor();
  assert.equal(await row.getByRole("button", { name: /Withdraw/ }).count(), 0);
  assert.deepEqual(
    {
      ...f.db
        .prepare(
          "SELECT status, withdrawnBy, revision FROM standing_instructions",
        )
        .get(),
    },
    { status: "withdrawn", withdrawnBy: "operator", revision: 2 },
  );
});
