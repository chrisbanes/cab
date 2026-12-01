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
  const [notesFile, reportFile] = [
    file("notes.md", notes, "text/markdown"),
    file("report.pdf", report, "application/pdf"),
  ];
  a.result("Exported the report.", {
    sourceId: a.source.sourceId,
    artifacts: [notesFile, reportFile],
  });
  const web = await journey.start("fixture.web", () => f.startWeb());
  browser = await journey.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport: desktop });
  journey.observe(page);
  page.setDefaultTimeout(5000);
  await stubReadiness(page);
  const reads: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/artifacts/")) reads.push(r.url());
  });
  await signIn(page, web, `/tasks/${a.taskId}`);

  const evidence = page.locator("#result-evidence");
  await evidence.getByText("Evidence", { exact: true }).waitFor();
  // Nothing is read until the Evidence section opens.
  assert.deepEqual(reads, []);
  await evidence.getByText("Evidence", { exact: true }).click();
  // Like the images, a file is read once it scrolls into view.
  await evidence
    .locator(`[data-record-id="${notesFile.artifactId}"]`)
    .scrollIntoViewIfNeeded();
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
  // A withheld read (503) is not mistaken for a removed file: it keeps Retry.
  await page.route(`**/artifacts/${notesFile.artifactId}`, (route) =>
    route.fulfill({ status: 503, body: "{}" }),
  );
  await page.reload();
  await evidence.getByText("Evidence", { exact: true }).click();
  const notesFigure = evidence.locator(
      `[data-record-id="${notesFile.artifactId}"]`,
    ),
    reportFigure = evidence.locator(
      `[data-record-id="${reportFile.artifactId}"]`,
    );
  await notesFigure.scrollIntoViewIfNeeded();
  await notesFigure.getByText(artifactUnavailableText(false)).waitFor();
  await notesFigure
    .getByRole("button", { name: "Retry recorded preview" })
    .waitFor();
  // The PDF's read is a 404 after removal: gone, with no retry.
  await reportFigure
    .getByRole("button", { name: "Download report.pdf" })
    .click();
  await reportFigure.getByText(artifactUnavailableText(true)).waitFor();
  assert.equal(
    await reportFigure.getByRole("button", { name: /Retry/ }).count(),
    0,
  );
});
