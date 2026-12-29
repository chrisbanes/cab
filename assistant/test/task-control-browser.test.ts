import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Browser, Page } from "playwright";
import {
  browserTest as test,
  fakeRepositoryTools,
  signedInPage,
  signIn,
  until,
} from "./fixtures.js";

/** Tasks on a repository with one slot, a task under way, one behind it and one that clashes. */
async function oneRepository(t: TestContext, browser: Browser) {
  const tools = await fakeRepositoryTools(t);
  await tools.thread("worker", "running", Date.now());
  const signedIn = await signedInPage(t, browser, "/tasks", {
    agent: { runtime: "claude" },
    sources: tools.sources,
  });
  const { service } = signedIn.f;
  const { credential } = service.credentials.issue({
    name: "Lead bot",
    scope: "read-write",
  });
  service.repositories.add(
    { name: "octo/alpha", leadThread: "lead-thread", slots: 1 },
    () => {},
  );
  const add = async (title: string, more: object = {}) =>
    (
      await service.repositories.addTask(
        credential.id,
        {
          commandId: randomUUID(),
          repository: "octo/alpha",
          title,
          ...more,
        },
        service.access(),
        () => {},
      )
    ).response.task;
  const working = await add("Fix the sign", {
    stage: "working",
    thread: "worker",
    files: ["sign.ts"],
  });
  await add("Light the sign", {
    files: ["light.ts"],
    waitsFor: [working.id],
  });
  await add("Paint the door", { files: ["door.ts"] });
  await signedIn.page.reload();
  return { ...signedIn, working };
}

const button = (page: Page, label: string, title: string) =>
  page
    .locator(".today-list")
    .getByRole("button", { name: `${label}: ${title}`, exact: true });

async function pressThrough(page: Page) {
  // Start anyway shows only where full slots stand alone.
  await button(page, "Start anyway", "Paint the door").waitFor();
  assert.equal(await button(page, "Start anyway", "Light the sign").count(), 0);
  await button(page, "Start", "Light the sign").click();
  await page.getByText(/^Not started: .*it waits for “Fix the sign”/).waitFor();
  await button(page, "Hold", "Paint the door").click();
  // The pressed button is gone; the task keeps keyboard focus.
  await page.locator(".task-controls:focus").first().waitFor();
  await button(page, "Release", "Paint the door").click();
  await button(page, "Start anyway", "Paint the door").click();
  await page.getByText("You approved its start.").waitFor();

  await button(page, "Stop", "Fix the sign").click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByText(/branch, worktree and pull request are kept/)
    .waitFor();
  await dialog.getByText("Waiting behind it: “Light the sign”.").waitFor();
  // The safe choice has focus, and keeping it running changes nothing.
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    "Keep it running",
  );
  await page.keyboard.press("Enter");
  await button(page, "Stop", "Fix the sign").click();
  await dialog.getByRole("button", { name: "Stop task" }).click();
  await page.getByText("Stopping…").waitFor();
  await button(page, "Resume", "Fix the sign").click();
  await button(page, "Stop", "Fix the sign").waitFor();
}

test("each button works from the board on a desktop", async (t, browser) => {
  const { page } = await oneRepository(t, browser);
  await page.locator(".today-board").waitFor();
  await pressThrough(page);
  await page.getByRole("button", { name: "Start a task" }).click();
  const dialog = page.getByRole("dialog", { name: "Start a task" });
  await dialog.getByLabel("Issue number or description").fill("#41");
  await dialog.getByRole("button", { name: "Start", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  await page.getByText("Issue #41").first().waitFor();
});

test("each button works from the list at phone width, which never scrolls sideways", async (t, browser) => {
  const { page } = await oneRepository(t, browser);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.locator('[data-section="tasks"] .today-rows').waitFor();
  await pressThrough(page);
  await until(() =>
    page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  );
});

test("a refused Resume keeps its reason when the list was out of date at the press", async (t, browser) => {
  const { page, f } = await oneRepository(t, browser);
  const { repositories } = f.service;
  const { credential } = f.service.credentials.issue({
    name: "Other lead",
    scope: "read-write",
  });
  await button(page, "Stop", "Fix the sign").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Stop task" })
    .click();
  await button(page, "Resume", "Fix the sign").waitFor();
  // Hold every reread, so the list on screen never hears of the clashing task.
  const reads = "**/today";
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(reads, async (route) => {
    await held;
    // A read the page gave up on can't go on.
    await route.continue().catch(() => {});
  });
  const clashing = (
    await repositories.addTask(
      credential.id,
      {
        commandId: randomUUID(),
        repository: "octo/alpha",
        title: "Repaint the sign",
        stage: "working",
        files: ["sign.ts"],
      },
      f.service.access(),
      () => {},
    )
  ).response.task;
  const answered = page.waitForResponse((r) => r.url().endsWith("/resume"));
  await button(page, "Resume", "Fix the sign").click();
  await answered;
  release();
  const reason = page.getByText(/^Not resumed: .*“Repaint the sign”/);
  await page.getByText("Repaint the sign", { exact: true }).first().waitFor();
  await reason.waitFor();
  assert.equal(await reason.count(), 1);
  // Once the clashing task moves on, the reason is out of date.
  await repositories.updateTask(
    clashing.id,
    credential.id,
    { stage: "reviewing" },
    f.service.access(),
    () => {},
  );
  await reason.waitFor({ state: "detached" });
});

test("on touch every button, dropdown and text field is at least 44px high on each page", async (t, browser) => {
  const { f, web } = await oneRepository(t, browser);
  const { thread } = (
    await f.service.assistant.start(
      { commandId: randomUUID(), text: "Watch supplier prices" },
      f.service.access(),
    )
  ).response;
  // A phone, and a tablet too wide for the phone's own rules.
  for (const width of [390, 834]) {
    const context = await browser.newContext({
      viewport: { width, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const tall = async (where: string) => {
      const boxes = await page
        .locator(
          '[data-slot="button"], .control, select, input:not([type="checkbox"], [type="radio"])',
        )
        .evaluateAll((controls) =>
          controls
            .filter((c) => c.checkVisibility())
            .map(
              (c) =>
                [
                  c.getAttribute("aria-label") ?? c.textContent ?? c.id,
                  c.getBoundingClientRect().height,
                ] as const,
            ),
        );
      assert.ok(boxes.length > 0, where);
      assert.deepEqual(
        boxes.filter(([, height]) => height < 44),
        [],
        `${where} at ${width}px`,
      );
    };
    await page.goto(`${web.origin}/tasks`);
    await page.getByLabel("Password").waitFor();
    await tall("sign-in");
    await signIn(page, web, "/tasks");
    await button(page, "Stop", "Fix the sign").waitFor();
    await tall("Tasks");
    await page.getByRole("button", { name: "Start a task" }).tap();
    await page.getByLabel("Issue number or description").waitFor();
    await tall("Start a task");
    for (const [path, shown] of [
      ["/threads", page.getByRole("searchbox")],
      [`/threads/${thread.id}`, page.getByRole("button", { name: "Archive" })],
      // Its starters load after the rest of the page.
      [
        "/automations",
        page.getByRole("button", { name: "Daily deadline brief" }),
      ],
      ["/settings", page.getByLabel("Merge without asking for octo/alpha")],
    ] as const) {
      await page.goto(web.origin + path);
      await shown.first().waitFor();
      await tall(path);
    }
  }
});
