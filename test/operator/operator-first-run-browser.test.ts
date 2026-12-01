import assert from "node:assert/strict";
import { builtInProject } from "../../src/core/project-names.js";
import type { Locator, Page } from "playwright";
import type { BrowserJourney } from "../fixtures/browser-diagnostics.js";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import {
  desktop,
  inFirstViewport,
  noPageOverflow,
  outcomeMessages,
  phone,
} from "../fixtures/operator-settings.js";
import { refreshed } from "../fixtures/browser-waits.js";
import { createFakeGh } from "../fixtures/fake-gh.js";
import {
  readinessBody,
  atlasIssueReader,
  chooseRepository,
  setupJourney,
  stubReadiness,
} from "../fixtures/setup-browser.js";
const test = browserSuite("operator-first-run-browser");

/** Every target is wholly in the first screen, unscrolled and without sideways overflow. */
async function firstScreen(
  journey: BrowserJourney,
  page: Page,
  where: string,
  targets: Locator[],
) {
  try {
    for (const target of targets)
      assert.equal(
        await inFirstViewport(page, target),
        true,
        `${where} is in the first view ${JSON.stringify(await target.boundingBox())}`,
      );
    assert.equal(
      await page.evaluate(() => scrollY),
      0,
      `${where} not scrolled`,
    );
    await noPageOverflow(page);
  } catch (error) {
    try {
      console.error(
        "first-screen-observation",
        JSON.stringify({
          where,
          ...(await page.evaluate(() => ({
            scroll: { x: scrollX, y: scrollY },
            viewport: { width: innerWidth, height: innerHeight },
            visualViewport: window.visualViewport
              ? {
                  width: visualViewport!.width,
                  height: visualViewport!.height,
                  offsetTop: visualViewport!.offsetTop,
                  offsetLeft: visualViewport!.offsetLeft,
                }
              : null,
            focusTag: document.activeElement?.tagName ?? null,
          }))),
          targets: await Promise.all(
            targets.map((target) => target.boundingBox()),
          ),
        }),
      );
      await journey.capture(page, "first-screen-failure", false);
    } catch {
      console.error("first-screen-observation-unavailable");
    }
    throw error;
  }
}

// docs/user-flows/first-run.md: a fresh sign-in on Home to a created task. Readiness is
// stubbed to pass because the fixture host has no Codex login to read.
async function firstRun(
  journey: BrowserJourney,
  viewport: typeof desktop,
  engine?: "webkit",
  // A repository with its GitHub Project: the ready check offers Preview and import now.
  linked = false,
  starters = true,
) {
  const gh = createFakeGh();
  journey.cleanup(async () => gh.close(), "fake-gh.close");
  const { f, page } = await setupJourney(journey, {
    profiles: false,
    readiness: async () => JSON.parse(readinessBody()),
    discovery: linked,
    path: "/",
    viewport,
    ...(engine ? { engine } : {}),
    ...(linked
      ? { ghExecutable: gh.executable, readerFactory: atlasIssueReader }
      : {}),
  });
  await stubReadiness(page);
  // Not counted: it applies the stub to the Home card's own readiness read.
  await page.reload();
  let interactions = 0;
  const click = async (target: Locator) => {
    await target.click();
    interactions++;
  };
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });

  const card = page.getByRole("region", { name: "Get cab running" });
  const row = card.locator("li[aria-label]").filter({ hasText: "Project" });
  const create = card.getByRole("link", {
    name: "Create project",
    exact: true,
  });
  await create.waitFor();
  await row.getByText("Next", { exact: true }).waitFor();
  await firstScreen(journey, page, "Home", [card, create]);
  await click(create);

  const profile = page.getByRole("group", { name: "New default agent" });
  const projectName = page.getByLabel("Project name", { exact: true });
  const profileName = profile.getByLabel("Agent name", { exact: true });
  const createProfile = profile.getByRole("button", { name: "Create agent" });
  const createProject = button("Create paused project");
  await profile.waitFor();
  // One screen's form fill counts as one interaction.
  await projectName.fill("Atlas");
  await profileName.fill("Ada");
  const starter = profile.getByRole("checkbox", { name: /Adds Implementer/ });
  assert.equal(await starter.isChecked(), true);
  if (!starters) await starter.uncheck();
  interactions++;
  await firstScreen(journey, page, "setup", [
    projectName,
    profileName,
    createProfile,
    createProject,
  ]);
  // The repository joins the same fill; the screens above were checked before it.
  if (linked) {
    await chooseRepository(page, "acme/atlas");
    await page.getByLabel("Local repository path").fill("~/src/atlas");
    await page.getByLabel("Local repository path").blur();
    await page
      .getByText(/^Verified on this Mac: git checkout · origin acme\/atlas/)
      .waitFor();
    // Create records the gh credential only once step 3 has read the login.
    await page
      .getByText(/^GitHub source credential: GitHub CLI · @octo\. /)
      .waitFor();
  }
  await click(createProfile);
  const lead = page.getByLabel("Default agent", { exact: true });
  await lead.waitFor();
  assert.equal(
    await lead.evaluate(
      (el) => (el as HTMLSelectElement).selectedOptions[0]?.text,
    ),
    "Ada",
  );
  // The repository fill scrolled the page; the sticky bar still keeps Create in view.
  if (linked) assert.equal(await inFirstViewport(page, createProject), true);
  else
    await firstScreen(journey, page, "setup with the profile", [
      lead,
      createProject,
    ]);
  await click(createProject);

  const ready = page.getByRole("region", { name: "Ready check" });
  const resume = ready.getByRole("button", {
    name: "Resume and create first item",
    exact: true,
  });
  await ready.waitFor();
  await ready.getByText("Checking readiness…").waitFor({ state: "detached" });
  assert.equal(await resume.isEnabled(), true);
  const imported = ready.getByRole("link", { name: "View imported items" });
  const importNow = ready.getByRole("button", {
    name: "Preview and import now",
    exact: true,
  });
  assert.equal(await imported.count(), 0);
  if (linked) {
    await firstScreen(journey, page, "ready check", [ready, importNow]);
    await click(importNow);
    await imported.waitFor(refreshed);
    for (const line of [/^Previewed/, /Read .* completely at/])
      assert.equal(
        await inFirstViewport(
          page,
          outcomeMessages(ready).filter({ hasText: line }),
        ),
        true,
        `${line} is in view`,
      );
    assert.equal(await inFirstViewport(page, imported), true);
    await noPageOverflow(page);
  } else {
    assert.equal(await importNow.count(), 0);
    await firstScreen(journey, page, "ready check", [ready, resume]);
  }
  // The project setup created, not the built-in project.
  const project = f.service
    .domain()
    .projects()
    .find((p) => p.id !== builtInProject.id);
  assert.ok(project);
  const importedTasks = f.service.domain().tasks(String(project.id)).length;
  assert.equal(importedTasks > 0, linked);
  await click(resume);

  const composerProject = page.getByLabel("Project", { exact: true }),
    title = page.getByLabel("Item title", { exact: true }),
    outcome = page.getByLabel("Desired outcome", { exact: true }),
    verdict = page.getByRole("region", { name: "If you create it now" }),
    badge = verdict.getByText(/^(Will wait|Starts now)$/),
    start = button("Create and start");
  await title.waitFor();
  assert.equal(await composerProject.inputValue(), String(project.id));
  await title.fill("First item");
  await outcome.fill("The first task is created.");
  interactions++;
  await badge.waitFor();
  await firstScreen(journey, page, "composer", [
    composerProject,
    title,
    outcome,
    verdict,
    badge,
    start,
  ]);
  await click(start);

  const created = page.getByRole("region", { name: "Item created" });
  const open = created.getByRole("link", { name: "Open item" });
  await created.waitFor();
  await firstScreen(journey, page, "result", [created, open]);
  assert.equal(interactions, linked ? 8 : 7);
  const domain = f.service.domain();
  assert.equal(domain.projects().length, 2);
  assert.equal(domain.profiles().length, starters ? 3 : 1);
  assert.equal(
    domain.permittedProfiles(String(project.id)).length,
    starters ? 2 : 0,
  );
  assert.equal(domain.project(String(project.id)).paused, 0);
  assert.equal(domain.tasks(String(project.id)).length, importedTasks + 1);
}

for (const starters of [true, false]) {
  for (const linked of [false, true]) {
    for (const [label, viewport] of [
      ["1366 x 900", desktop],
      ["390 x 844", phone],
    ] as const)
      test(`first run budget: ${linked ? "eight" : "seven"} interactions, starters ${starters ? "on" : "off"}, ${linked ? "linked Project" : "repository-free"} (${label})`, async (_t, journey) => {
        await firstRun(journey, viewport, undefined, linked, starters);
      });
    test(
      `first run budget: ${linked ? "eight" : "seven"} interactions, starters ${starters ? "on" : "off"}, ${linked ? "linked Project" : "repository-free"} in WebKit (390 x 844)`,
      { browserEngine: "webkit" },
      async (_t, journey) => {
        journey.restart();
        await firstRun(journey, phone, "webkit", linked, starters);
      },
    );
  }
}
