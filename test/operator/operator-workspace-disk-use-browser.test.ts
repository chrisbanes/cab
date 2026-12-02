import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import { desktop, startSettings } from "../fixtures/operator-settings.js";

const test = browserSuite("operator-workspace-disk-use-browser");

test("Runtime & recovery measures workspace disk use only when asked, and shows workspaces still measuring", async (_t, journey) => {
  let release!: () => void;
  let held: Promise<void> = new Promise((resolve) => {
    release = resolve;
  });
  const { f, ids, page } = await startSettings(
    journey,
    "/settings/runtime",
    desktop,
    undefined,
    {
      serviceOptions: {
        maintenancePass: {
          every: () => () => {},
          diskUseWaitMs: 50,
          measure: async (roots) => {
            await held;
            return new Map(roots.map((r) => [r.key, 1_500_000_000]));
          },
        },
      },
    },
  );
  const taskId = randomUUID();
  f.service.domain().execute({
    type: "task.create",
    actor: "operator",
    key: randomUUID(),
    projectId: ids.atlas,
    taskId,
    title: "Disk use task",
    outcome: "O",
  });
  await f.service.provisionTask(taskId, []);
  const reads: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/api/operator/workspace-disk-use"))
      reads.push(r.url());
  });
  await page.reload();
  const panel = page.locator("section.settings-panel", {
    has: page.getByRole("heading", { name: "Workspace disk use" }),
  });
  await panel.getByRole("button", { name: "Measure disk use" }).waitFor();
  await page.waitForLoadState("networkidle");
  assert.deepEqual(reads, [], "nothing is measured on load");

  await panel.getByRole("button", { name: "Measure disk use" }).click();
  const link = panel.getByRole("link", { name: "Disk use task" });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), `/tasks/${taskId}`);
  const row = panel.locator(".settings-row", {
    has: page.getByRole("link", { name: "Disk use task" }),
  });
  await row.getByText("Measuring… · Last turn: No ended turn").waitFor();
  await panel.getByText(/^Total .*still measuring$/).waitFor();
  assert.equal(reads.length, 1);

  release();
  held = Promise.resolve();
  await panel.getByRole("button", { name: "Measure again" }).click();
  await row.getByText("1.5 GB · Last turn: No ended turn").waitFor();
  await panel.getByText(/^Total \d+\.\d GB$/).waitFor();
  assert.equal(reads.length, 2);
});
