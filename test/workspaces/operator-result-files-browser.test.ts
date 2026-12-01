import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import { artifactUnavailableText } from "../../web/src/result-review-presentation.js";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { desktop, signIn } from "../fixtures/operator-settings.js";
import { stubReadiness } from "../fixtures/setup-browser.js";
import { seedReviewTask } from "../fixtures/task-review.js";
import { finishTask } from "../fixtures/workspace-removal.js";

const test = browserSuite("operator-result-files");
const notes = Buffer.from("# Findings\n\nThe export <b>works</b>.\n");
const report = Buffer.from("%PDF-1.7\n%fixture\n");

test("the item page lists and opens its agent's files, and shows them as no longer available once the workspace is removed", async (_t, journey) => {
  const f = await journey.start("fixture.create", () =>
    createOperatorFixture(undefined, undefined, journey.fixtureOptions),
  );
  let browser: Browser | undefined;
  journey.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const a = await seedReviewTask(f, "Atlas", "Export the report");
  const workspace = await f.service.taskWorkspace(a.taskId);
  assert.ok(workspace);
  await writeFile(join(workspace.path, "notes.md"), notes);
  await writeFile(join(workspace.path, "report.pdf"), report);
  const file = (
    relativePath: string,
    bytes: Buffer,
    mime: "text/markdown" | "application/pdf",
  ) => ({
    artifactId: randomUUID(),
    label: relativePath,
    role: "evidence" as const,
    revision: 1,
    availability: "available" as const,
    file: {
      relativePath,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mime,
      size: bytes.length,
    },
  });
  a.result("Exported the report.", {
    sourceId: a.source.sourceId,
    artifacts: [
      file("notes.md", notes, "text/markdown"),
      file("report.pdf", report, "application/pdf"),
    ],
  });
  const web = await journey.start("fixture.web", () => f.startWeb());
  browser = await journey.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport: desktop });
  journey.observe(page);
  page.setDefaultTimeout(5000);
  await stubReadiness(page);
  await signIn(page, web, `/tasks/${a.taskId}`);

  const evidence = page.locator("#result-evidence");
  await evidence.getByText("Evidence", { exact: true }).click();
  // Markdown renders as text: its HTML is never interpreted.
  await evidence.getByRole("heading", { name: "Findings" }).waitFor();
  assert.equal(await evidence.locator("b").count(), 0);
  await evidence.getByText(/report\.pdf .* · 18 bytes$/).waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    evidence.getByRole("button", { name: "Download report.pdf" }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "report.pdf");

  // Removing the workspace removes the files cab never copied.
  finishTask(f.service, a.taskId);
  const removed = await f.service.removeTaskWorkspace(a.taskId, "manual");
  assert.equal(removed.outcome, "cleaned", JSON.stringify(removed));
  await page.reload();
  await evidence.getByText("Evidence", { exact: true }).click();
  const gone = evidence.getByText(artifactUnavailableText(true));
  await gone.first().waitFor();
  await evidence.getByRole("button", { name: "Download report.pdf" }).click();
  await gone.nth(1).waitFor();
  assert.equal(
    await evidence.getByRole("button", { name: /Retry/ }).count(),
    0,
  );
});
