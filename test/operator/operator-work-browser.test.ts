import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type Page, type Route } from "playwright";
import {
  browserSuite,
  captureBrowserEvidence,
  type BrowserJourney,
} from "../fixtures/browser-diagnostics.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import type { exhaustibleRuntime } from "../fixtures/runtime-exhaustion.js";
import { openMoreFilters, seedCatalog } from "../fixtures/operator-work.js";

const test = browserSuite("operator-work-browser");
const uuidText = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i;
const desktop = { width: 1366, height: 900 },
  phone = { width: 390, height: 844 };

/**
 * One fixture, one Chromium page and the seeded catalog, signed in on `path`. The seeded
 * Draft, Done and Cancelled tasks are not Ready, so a task view opens with Any readiness
 * (remembered for later bare visits) unless `defaults` keeps the Ready default.
 */
async function open(
  defaults: boolean,
  journey: BrowserJourney,
  path = "/tasks",
  runtimes?: Pick<
    ReturnType<typeof exhaustibleRuntime>,
    "factory" | "serviceOptions"
  >,
  afterSeed?: (
    f: Awaited<ReturnType<typeof createOperatorFixture>>,
  ) => Promise<void>,
) {
  const f = await journey.start("fixture.create", () =>
    runtimes
      ? (createOperatorFixture(
          undefined,
          undefined,
          journey.fixtureOptions,
          runtimes.factory,
          runtimes.serviceOptions,
        ) as unknown as ReturnType<typeof createOperatorFixture>)
      : createOperatorFixture(undefined, undefined, journey.fixtureOptions),
  );
  let browser: Browser | undefined;
  journey.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const ids = await seedCatalog(f);
  await afterSeed?.(f);
  const web = await journey.start("fixture.web", () => f.startWeb());
  browser = await journey.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport: desktop });
  journey.observe(page);
  page.setDefaultTimeout(5000);
  let commandPosts = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      commandPosts++;
  });
  // The cross-project task list is gone; its List and Board remain on the project page.
  const url = new URL(
    web.origin + path.replace(/^\/tasks(?=\?|$)/, `/projects/${ids.projectId}`),
  );
  if (
    !defaults &&
    !url.searchParams.has("ready") &&
    /^\/projects\/[^/]+$/.test(url.pathname)
  )
    url.searchParams.set("ready", "any");
  await page.goto(url.href);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
  return { f, ids, web, page, commands: () => commandPosts };
}
type StartArgs = [
  journey: BrowserJourney,
  path?: string,
  runtimes?: Parameters<typeof open>[3],
  afterSeed?: Parameters<typeof open>[4],
];
const start = (...args: StartArgs) => open(false, ...args);
const startDefaults = (...args: StartArgs) => open(true, ...args);
const shot = (page: Page, name: string) => captureBrowserEvidence(page, name);
const taskIds = (page: Page, scope = "main") =>
  page
    .locator(`${scope} [data-task-id]`)
    .evaluateAll((es) => es.map((e) => e.getAttribute("data-task-id")).sort());
const noPageOverflow = (page: Page) =>
  page.evaluate(
    () =>
      document.documentElement.scrollWidth <=
      document.documentElement.clientWidth,
  );
const mainText = (page: Page) => page.locator("main").innerText();
test("toolbar puts the filters, switch and count on one row with Active tasks as the default", async (_t, journey) => {
  const { ids, web, page, commands } = await startDefaults(journey);
  const state = page.getByRole("combobox", { name: "State", exact: true });
  await page
    .getByRole("heading", { name: "Project items", level: 2 })
    .waitFor();
  await page
    .locator(`.task-list [data-task-id="${ids.question.id}"]`)
    .waitFor();
  const tops = await Promise.all(
    [
      state,
      page.getByRole("button", { name: "List", exact: true }),
      page.getByRole("button", { name: "Board", exact: true }),
    ].map((c) => c.evaluate((e) => e.getBoundingClientRect().top)),
  );
  assert.ok(Math.max(...tops) - Math.min(...tops) <= 4, `one row: ${tops}`);
  assert.equal(await page.locator(".work-toolbar label").count(), 0);
  assert.equal(await page.getByLabel("Source").isVisible(), false);
  assert.equal(
    await state.evaluate(
      (s: HTMLSelectElement) => s.selectedOptions[0]?.textContent,
    ),
    "Active items",
  );
  const active = page.locator(".task-list");
  for (const hidden of ["Completed result", "Cancelled work"])
    assert.equal(
      await active.getByRole("link", { name: hidden, exact: true }).count(),
      0,
    );
  assert.equal(
    await page.locator(".work-count").innerText(),
    "8 Ready of 10 eligible items · 2 drafts hidden",
  );
  await shot(page, "1366-tasks-toolbar");

  await state.selectOption("All items");
  await page.waitForURL((u) => u.searchParams.get("state") === "all");
  // The seeded Done and Cancelled tasks are not Ready, so the default readiness hides them.
  await openMoreFilters(page);
  await page.getByLabel("Readiness").selectOption("any");
  await page.waitForURL((u) => u.searchParams.get("ready") === "any");
  for (const shown of ["Completed result", "Cancelled work"])
    await active.getByRole("link", { name: shown, exact: true }).waitFor();
  await state.selectOption("Stopping");
  await page.waitForURL((u) => u.searchParams.get("state") === "Stopping");
  assert.deepEqual(
    await taskIds(page),
    [ids.normal.id, ids.uncertainStop.id].sort(),
  );
  await page.reload();
  assert.equal(await state.inputValue(), "Stopping");
  await page.goBack();
  await page.waitForURL((u) => u.searchParams.get("state") === "all");
  await page.goForward();
  await page.waitForURL((u) => u.searchParams.get("state") === "Stopping");

  // Filter tasks, Source and Readiness live in the disclosure, which opens for a URL filter.
  await page.goto(`${web.origin}/projects/${ids.projectId}?q=Question`);
  assert.equal(
    await page.locator(".work-more").getAttribute("aria-expanded"),
    "true",
  );
  assert.equal(await page.getByLabel("Filter items").inputValue(), "Question");
  assert.equal(await page.getByLabel("Search tasks").count(), 0);
  // A bare URL would restore the remembered filter, so forget it first.
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  assert.equal(
    await page.locator(".work-more").getAttribute("aria-expanded"),
    "false",
  );
  await openMoreFilters(page);
  await page.getByLabel("Filter items").fill("Normal Stop");
  await page.waitForURL((u) => u.searchParams.get("q") === "Normal Stop");
  assert.deepEqual(await taskIds(page), [ids.normal.id]);
  await page.getByLabel("Filter items").fill("");
  // Include both readiness states while checking the source filter.
  await page.getByLabel("Readiness").selectOption("any");
  await page.getByLabel("Source").selectOption("github");
  await page.waitForURL((u) => u.searchParams.get("source") === "github");
  assert.deepEqual(await taskIds(page), [ids.importedId]);
  await page.getByLabel("Source").selectOption("");
  await page.getByLabel("Readiness").selectOption("no");
  await page.waitForURL((u) => u.searchParams.get("ready") === "no");
  assert.ok((await taskIds(page)).includes(ids.draft));

  // The switch keeps every filter and the same task set, and sends no command.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?state=all&q=a&source=local&ready=any`,
  );
  await page.locator(".task-list [data-task-id]").first().waitFor();
  const before = await taskIds(page);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.locator(".board-columns").waitFor();
  const url = new URL(page.url());
  for (const [key, value] of [
    ["state", "all"],
    ["q", "a"],
    ["source", "local"],
    ["ready", "any"],
    ["view", "board"],
  ] as const)
    assert.equal(url.searchParams.get(key), value, key);
  assert.deepEqual(await taskIds(page), before);
  assert.equal(commands(), 0);
});

const filtersKey = "cab.task-filters.v1";
const stored = (page: Page) =>
  page.evaluate((key) => localStorage.getItem(key), filtersKey);
/** The catalog project's sidebar link: its List and Board are the task views. */
const tasksLink = (page: Page) =>
  page.locator(".sidebar").getByRole("link", { name: /^Service integration/ });

test("default readiness discloses hidden drafts in List and Board and Show preserves other filters", async (_t, journey) => {
  const { ids, web, page } = await startDefaults(
    journey,
    "/tasks?source=local&view=list",
  );
  await page.locator(`.task-list [data-task-id="${ids.ready}"]`).waitFor();
  assert.equal(
    await page.locator(".work-count").innerText(),
    "7 Ready of 9 eligible items · 2 drafts hidden",
  );
  await page
    .getByRole("button", { name: "Show 2 hidden items", exact: true })
    .click();
  await page.waitForURL(
    (url) =>
      url.searchParams.get("ready") === "any" &&
      url.searchParams.get("state") === null &&
      url.searchParams.get("source") === "local" &&
      url.searchParams.get("view") === null,
  );
  await page
    .getByText("2 items are not Ready.", {
      exact: true,
    })
    .waitFor();
  assert.equal(
    await page
      .locator(".task-list .task-reason")
      .filter({ hasText: "Draft: not Ready" })
      .count(),
    0,
  );
  await openMoreFilters(page);
  await page.getByLabel("Readiness", { exact: true }).selectOption("yes");
  await page.waitForURL(
    (url) =>
      url.searchParams.get("ready") === null &&
      url.searchParams.get("view") === null,
  );
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.locator("#column-Draft").waitFor();
  assert.equal(
    await page.locator(".work-count").innerText(),
    "7 Ready of 9 eligible items · 2 drafts hidden",
  );
  assert.equal(
    await page.locator("#column-Draft .board-column-count").innerText(),
    "0",
  );
  await page.getByText("2 hidden by Ready filter", { exact: true }).waitFor();
  await page
    .getByRole("button", { name: "Show 2 hidden items", exact: true })
    .click();
  await page.waitForURL(
    (url) =>
      url.searchParams.get("ready") === "any" &&
      url.searchParams.get("state") === null &&
      url.searchParams.get("source") === "local" &&
      url.searchParams.get("view") === "board",
  );
  assert.equal(await page.locator("#column-Draft .task-card").count(), 2);
  await page.getByText("2 items are not Ready.", { exact: true }).waitFor();
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?state=all&source=local&ready=any&view=board`,
  );
  await page.getByText("2 items are not Ready.", { exact: true }).waitFor();
});

test("mixed dependency holds stay attributed in the project List and Board and the Inbox", async (_t, journey) => {
  const { ids, web, page } = await startDefaults(journey);
  const heldIds = [ids.ready, ids.waiting, ids.importedId, ids.draft];
  await page.route("**/api/operator/task-list*", async (route) => {
    const response = await route.fetch(),
      json = await response.json();
    json.data.tasks = json.data.tasks.filter((task: { id: string }) =>
      heldIds.includes(task.id),
    );
    for (const task of json.data.tasks) {
      task.ready = true;
      task.execution.state = "idle";
      task.admission = {
        eligible: false,
        reasons: [
          heldIds.indexOf(task.id) < 2
            ? "imported-blockers-unknown"
            : "imported-blockers-blocked",
        ],
      };
    }
    await route.fulfill({ response, json });
  });
  for (const path of [
    `/projects/${ids.projectId}?ready=any`,
    `/projects/${ids.projectId}?ready=any&view=board`,
    "/inbox?tab=in-progress",
  ]) {
    await page.goto(web.origin + path);
    for (const [index, id] of heldIds.entries()) {
      const reason = page.locator(`[data-task-id="${id}"] .task-reason`);
      await reason.waitFor();
      assert.equal(
        await reason.innerText(),
        index < 2
          ? "Source dependencies unavailable"
          : "Waiting on a source dependency",
        path,
      );
    }
    assert.equal(
      await page
        .getByText(/tasks share this readiness\/dependency reason/)
        .count(),
      0,
    );
  }
});

test("task filters are remembered across navigation and reload, and the URL wins", async (_t, journey) => {
  const { ids, web, page } = await startDefaults(journey, "/tasks");
  // Ready is the default readiness: a fresh visit lists no Draft task and stores nothing.
  await page.locator(".task-list [data-task-id]").first().waitFor();
  assert.ok(!(await taskIds(page, ".task-list")).includes(ids.draft));
  await openMoreFilters(page);
  assert.equal(await page.getByLabel("Readiness").inputValue(), "yes");
  assert.equal(new URL(page.url()).search, "");
  assert.equal(await stored(page), null);

  // A filtered visit is remembered, and the bare project link restores it.
  const filtered = "?state=all&source=local&ready=any";
  await page.goto(`${web.origin}/projects/${ids.projectId}${filtered}`);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  const expected = await taskIds(page, ".task-list");
  assert.ok(expected.includes(ids.draft));
  await page.goto(`${web.origin}/search`);
  await tasksLink(page).click();
  await page.waitForURL((u) => u.search === filtered);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  assert.deepEqual(await taskIds(page, ".task-list"), expected);
  await openMoreFilters(page);
  assert.equal(await page.getByLabel("Readiness").inputValue(), "any");
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await page.waitForURL((u) => u.search === filtered);
  assert.deepEqual(await taskIds(page, ".task-list"), expected);

  // The URL wins and becomes the remembered set.
  await page.goto(`${web.origin}/projects/${ids.projectId}?ready=no`);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  const unready = await taskIds(page, ".task-list");
  assert.ok(unready.includes(ids.draft));
  assert.ok(!unready.includes(ids.question.id));
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await page.waitForURL((u) => u.search === "?ready=no");

  // A project page keeps its route's project and the remembered project.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?project=${ids.pausedProject}&state=all&ready=any`,
  );
  await page.locator(".task-list [data-task-id]").first().waitFor();
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await page.waitForURL((u) => u.search === "?state=all&ready=any");
  await page
    .locator(`.task-list [data-task-id="${ids.question.id}"]`)
    .waitFor();
  assert.equal((await taskIds(page, ".task-list")).includes(ids.paused), false);
});

test("active filters are counted, reset in one step and undone by Back", async (_t, journey) => {
  const { f, ids, web, page } = await startDefaults(journey, "/tasks");
  const summary = page.locator(".work-more"),
    reset = page.getByRole("button", { name: "Reset filters" });
  await page.locator(".task-list [data-task-id]").first().waitFor();
  assert.equal(await summary.innerText(), "More filters");
  assert.equal(await reset.count(), 0);
  await page.goto(`${web.origin}/projects/${ids.projectId}?source=github`);
  await page.locator(".work-more").waitFor();
  // A URL filter opens the disclosure; the indicator is for when it is collapsed.
  await summary.click();
  assert.equal(await summary.getAttribute("aria-expanded"), "false");
  assert.match(await summary.innerText(), /More filters · 1 active$/);
  assert.equal(await reset.count(), 1);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?source=github&ready=any`,
  );
  await page.locator(".work-more").waitFor();
  assert.match(await summary.innerText(), /More filters · 2 active$/);

  // Reset pushes the defaults and forgets the set; Back returns to the filtered URL.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?state=all&view=board`,
  );
  await page.locator(".board-columns").waitFor();
  await reset.click();
  await page.waitForURL((u) => u.search === "?view=board");
  assert.equal(await reset.count(), 0);
  assert.equal(await stored(page), "view=board");
  await page.goBack();
  await page.waitForURL((u) => u.search === "?state=all&view=board");
  assert.equal(await stored(page), "state=all&view=board");

  // The count line separates no tasks from no matches.
  await page.goto(`${web.origin}/projects/${ids.projectId}?q=zzz-no-match`);
  await page
    .getByText("No items match these filters", { exact: true })
    .waitFor();
  assert.equal(await reset.count(), 1);
  await reset.click();
  await page.waitForURL((u) => u.search === "");
  await page
    .locator(`.task-list [data-task-id="${ids.question.id}"]`)
    .waitFor();
  const emptyProject = randomUUID();
  f.service.domain().execute({
    type: "project.create",
    key: randomUUID(),
    actor: "operator",
    projectId: emptyProject,
    name: "Empty project",
    leadProfileId: ids.profileId,
  });
  await page.goto(`${web.origin}/projects/${emptyProject}`);
  await page.getByText("No items", { exact: true }).waitFor();
  assert.equal(await reset.count(), 0);
  // The default view hides drafts; an empty page offers the whole list instead of a dead end.
  const showAll = page.getByRole("button", { name: "Show all items" });
  assert.equal(await showAll.count(), 0);
  f.service.domain().execute({
    type: "task.create",
    key: randomUUID(),
    actor: "operator",
    projectId: emptyProject,
    taskId: randomUUID(),
    title: "Draft only",
    outcome: "Work",
    ready: false,
  });
  await page.goto(`${web.origin}/projects/${emptyProject}`);
  const showHidden = page.getByRole("button", {
    name: "Show 1 hidden items",
    exact: true,
  });
  await showHidden.waitFor();
  assert.equal(
    await page.locator(".work-count").innerText(),
    "No items match these filters · 1 other not-Ready items hidden",
  );
  assert.equal(await reset.count(), 0);
  assert.equal(await showAll.count(), 0);
  await showHidden.click();
  await page.waitForURL((u) => u.search === "?ready=any");
  await page.getByRole("link", { name: "Draft only", exact: true }).waitFor();
  assert.equal(await showAll.count(), 0);
  await page.goto(`${web.origin}/projects/${ids.pausedProject}?state=Done`);
  await page
    .getByText("No items match these filters", { exact: true })
    .waitFor();
});

test("typing in the text filter adds one history entry that one Back clears", async (_t, journey) => {
  const { ids, page } = await start(journey, "/inbox");
  await tasksLink(page).click();
  await page.waitForURL((u) => u.pathname === `/projects/${ids.projectId}`);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  const before = await page.evaluate(() => history.length);
  await openMoreFilters(page);
  await page.getByLabel("Filter items").pressSequentially("Normal");
  await page.waitForURL((u) => u.searchParams.get("q") === "Normal");
  assert.equal(await page.evaluate(() => history.length), before + 1);
  await page.goBack();
  await page.waitForURL(
    (u) =>
      u.pathname === `/projects/${ids.projectId}` && !u.searchParams.has("q"),
  );
  assert.equal(await page.getByLabel("Filter items").inputValue(), "");
  await page.goForward();
  await page.waitForURL((u) => u.searchParams.get("q") === "Normal");
  // Clearing the text leaves a URL with no query for it, and that must not bring it back.
  await page.getByLabel("Filter items").fill("");
  await page.waitForURL((u) => u.searchParams.get("q") === null);
  assert.doesNotMatch((await stored(page)) ?? "", /q=/);
});

test("Back and Forward show each entry's own filters", async (_t, journey) => {
  const { page } = await startDefaults(journey, "/tasks");
  await page.locator(".task-list [data-task-id]").first().waitFor();
  await openMoreFilters(page);
  await page.getByLabel("Source").selectOption("github");
  await page.waitForURL((u) => u.searchParams.get("source") === "github");
  assert.equal(await stored(page), "source=github");
  await page.goBack();
  await page.waitForURL((u) => u.search === "");
  assert.equal(await page.getByLabel("Source").inputValue(), "");
  assert.equal(await stored(page), null);
  await page.goForward();
  await page.waitForURL((u) => u.search === "?source=github");
  assert.equal(await stored(page), "source=github");
  // Reset is undone by Back and redone by Forward.
  await page.getByRole("button", { name: "Reset filters" }).click();
  await page.waitForURL((u) => u.search === "");
  await page.goBack();
  await page.waitForURL((u) => u.search === "?source=github");
  await page.goForward();
  await page.waitForURL((u) => u.search === "");
  assert.equal(await page.getByLabel("Source").inputValue(), "");
  assert.equal(await stored(page), null);
});

test("headers carry the new subtitles, one New item action and the page-owned refresh", async (_t, journey) => {
  const { ids, web, page } = await start(journey, "/inbox?tab=in-progress");
  await page.getByRole("heading", { name: "Inbox", level: 1 }).waitFor();
  assert.equal(
    await page.getByRole("link", { name: "New item", exact: true }).count(),
    1,
  );
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  const header = await page.locator(".page-header-title p").innerText();
  assert.match(
    header,
    /^\d+ items? shown · accountable lead Accountable lead$/,
  );
  assert.equal(
    Number(header.match(/^\d+/)?.[0]),
    await page.locator(".task-list [data-task-id]").count(),
  );
  await page
    .getByRole("link", { name: "Project settings", exact: true })
    .waitFor();
  assert.equal(
    await page
      .getByRole("link", { name: "Open existing project controls" })
      .count(),
    0,
  );
  assert.equal(await page.locator(".task-actions").count(), 0);
  await page.getByText(/^Updated \d{2}:\d{2}$/).waitFor();
  assert.equal(await page.getByText(/Task states read/).count(), 0);
  const reads = [
    page.waitForRequest(
      (r) => new URL(r.url()).pathname === "/api/operator/workspace",
    ),
    page.waitForRequest(
      (r) => new URL(r.url()).pathname === "/api/operator/inbox",
    ),
  ];
  await page
    .getByRole("button", { name: "Refresh items", exact: true })
    .click();
  await Promise.all(reads);
  await shot(page, "1366-project-toolbar");

  await page.setViewportSize(phone);
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await page.locator(".task-list [data-task-id]").first().waitFor();
  assert.ok(await noPageOverflow(page));
  const heights = await page
    .locator(".work-toolbar button, .work-toolbar select")
    .evaluateAll((es) =>
      es.map((e) => Math.round(e.getBoundingClientRect().height)),
    );
  assert.ok(
    heights.length >= 4 && heights.every((h) => h >= 44),
    `touch targets ${heights}`,
  );
  await shot(page, "390-tasks-toolbar");
});

test("a paused project's banner resumes it with confirmation and shows the save outcome", async (_t, journey) => {
  const { f, ids, page, web } = await start(journey);
  const d = f.service.domain();
  const sent: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      sent.push(request.postDataJSON());
  });
  const open = async () => {
    await page.goto(`${web.origin}/projects/${ids.pausedProject}`);
    await banner.waitFor();
  };
  const pauseAgain = () =>
    d.execute({
      type: "project.configure",
      key: randomUUID(),
      actor: "operator",
      projectId: ids.pausedProject,
      expectedVersion: Number(d.project(ids.pausedProject).version),
      paused: true,
    });
  const banner = page
    .getByRole("status")
    .filter({ hasText: "Project paused · New turns are held." });
  const resume = page.getByRole("button", {
    name: "Resume project",
    exact: true,
  });
  const dialog = page.getByRole("alertdialog");
  const confirm = () =>
    dialog.getByRole("button", { name: "Resume", exact: true }).click();
  await open();
  await banner
    .getByText("Resume doesn't clear stop, item or writer holds.")
    .waitFor();
  assert.equal(
    await page
      .getByRole("link", { name: "Project settings", exact: true })
      .count(),
    1,
  );
  // Pause stays in project configuration.
  assert.equal(await banner.getByRole("button", { name: /Pause/ }).count(), 0);

  // Cancel sends nothing.
  await resume.click();
  await dialog.getByText("Resume Paused project?").waitFor();
  await dialog.getByText("Holds and access are unchanged.").waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(sent.length, 0);
  assert.equal(d.project(ids.pausedProject).paused, 1);

  // Confirm sends exactly one project.configure and the outcome outlives the banner.
  await resume.click();
  await confirm();
  await page.getByText("Project resumed.", { exact: true }).waitFor();
  await banner.waitFor({ state: "hidden" });
  assert.equal(sent.length, 1);
  const first = sent[0];
  assert.ok(first);
  assert.deepEqual(
    { type: first.type, projectId: first.projectId, paused: first.paused },
    { type: "project.configure", projectId: ids.pausedProject, paused: false },
  );
  assert.deepEqual(Object.keys(first).sort(), [
    "expectedVersion",
    "key",
    "paused",
    "projectId",
    "type",
  ]);
  assert.equal(d.project(ids.pausedProject).paused, 0);
  assert.equal(await page.getByText("Project resumed.").count(), 1);
  assert.equal(await page.getByRole("button", { name: /Resum/ }).count(), 0);

  // A lost reply is unknown: Resume leaves, and Check resends the exact request.
  pauseAgain();
  await open();
  await page.route("**/api/operator/commands", (route) => route.abort());
  await resume.click();
  await confirm();
  const check = page.getByRole("button", { name: "Check whether it saved" });
  await check.waitFor();
  assert.equal(await page.getByRole("button", { name: /Resum/ }).count(), 0);
  assert.equal(sent.length, 2);
  await page.unroute("**/api/operator/commands");
  await check.click();
  await page.getByText("Project resumed.", { exact: true }).waitFor();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], sent[1]);
  assert.equal(d.project(ids.pausedProject).paused, 0);

  // A rejected save says so and leaves the banner with Resume project to try again.
  pauseAgain();
  await open();
  await page.route("**/api/operator/commands", (route) =>
    route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "invalid-input", message: "Rejected" },
      }),
    }),
  );
  await resume.click();
  await confirm();
  await page
    .getByText("Couldn't save. Your changes are still here.", { exact: true })
    .waitFor();
  await resume.waitFor();
  assert.equal(await page.getByText("Project resumed.").count(), 0);
  await page.unroute("**/api/operator/commands");

  // On a phone the banner and its button fit without page scroll.
  await page.setViewportSize(phone);
  await banner.waitFor();
  await resume.waitFor();
  assert.ok(await noPageOverflow(page));
});

test("a recorded resume hides the banner's action while the workspace read is still stale", async (_t, journey) => {
  const { f, ids, page, web } = await start(journey);
  const d = f.service.domain();
  let sent = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      sent++;
  });
  await page.goto(`${web.origin}/projects/${ids.pausedProject}`);
  const resume = page.getByRole("button", {
    name: "Resume project",
    exact: true,
  });
  await resume.waitFor();
  // The save is recorded, but the workspace read that clears the pause never arrives.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/operator/workspace", async (route) => {
    await held;
    await route.continue();
  });
  await resume.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Resume", exact: true })
    .click();
  await page.getByText("Project resumed.", { exact: true }).waitFor();
  assert.equal(d.project(ids.pausedProject).paused, 0);
  assert.equal(await page.getByRole("button", { name: /Resum/ }).count(), 0);
  assert.equal(
    await page.getByText("Project paused · New turns are held.").count(),
    0,
  );
  assert.equal(await page.getByText("Project resumed.").count(), 1);
  assert.equal(sent, 1);
  release();
  await page.getByText("Project resumed.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /Resum/ }).count(), 0);
  assert.equal(sent, 1);
});

test("a recorded resume stays suppressed across navigation until a read shows the project paused again", async (_t, journey) => {
  const { f, ids, page, web } = await start(journey);
  const d = f.service.domain();
  const sent: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      sent.push(request.postDataJSON());
  });
  await page.goto(`${web.origin}/projects/${ids.pausedProject}`);
  const banner = page
    .getByRole("status")
    .filter({ hasText: "Project paused · New turns are held." });
  const resume = page.getByRole("button", {
    name: "Resume project",
    exact: true,
  });
  const resumed = page.getByText("Project resumed.", { exact: true });
  await banner.waitFor();
  // The save is recorded, but every later workspace read fails: the page keeps the old one.
  await page.route("**/api/operator/workspace", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "unavailable", message: "Unavailable." },
      }),
    }),
  );
  await resume.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Resume", exact: true })
    .click();
  await resumed.waitFor();
  assert.equal(sent.length, 1);
  const recordedVersion = Number(d.project(ids.pausedProject).version);

  // Leave the project and come back inside the app: the stale read still says paused.
  await page
    .locator(".sidebar")
    .getByRole("link", { name: "Inbox" })
    .first()
    .click();
  await resumed.waitFor({ state: "hidden" });
  await page
    .locator(".sidebar")
    .getByRole("link", { name: "Paused project" })
    .click();
  await page
    .getByRole("link", { name: "Project settings", exact: true })
    .waitFor();
  // The mount purge clears the earlier confirmation; nothing else may take its place.
  await resumed.waitFor({ state: "hidden" });
  assert.equal(await banner.count(), 0);
  assert.equal(await page.getByRole("button", { name: /Resum/ }).count(), 0);
  assert.equal(sent.length, 1);
  assert.equal(await page.getByText(/saved elsewhere/).count(), 0);

  // Once a read shows the project paused again at a newer version, Resume is offered again.
  await page.unroute("**/api/operator/workspace");
  d.execute({
    type: "project.configure",
    key: randomUUID(),
    actor: "operator",
    projectId: ids.pausedProject,
    expectedVersion: recordedVersion,
    paused: true,
  });
  const pausedVersion = Number(d.project(ids.pausedProject).version);
  assert.ok(pausedVersion > recordedVersion);
  await page
    .getByRole("button", { name: "Refresh items", exact: true })
    .click();
  await banner.waitFor();
  assert.equal(await resumed.count(), 0);
  await resume.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Resume", exact: true })
    .click();
  await resumed.waitFor();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.expectedVersion, pausedVersion);
  assert.equal(d.project(ids.pausedProject).paused, 0);
});

test("a project paused again after a recorded resume offers Resume project on the same page", async (_t, journey) => {
  const { f, ids, page, web } = await start(journey);
  const d = f.service.domain();
  const sent: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      sent.push(request.postDataJSON());
  });
  await page.goto(`${web.origin}/projects/${ids.pausedProject}`);
  const banner = page
    .getByRole("status")
    .filter({ hasText: "Project paused · New turns are held." });
  const resume = page.getByRole("button", {
    name: "Resume project",
    exact: true,
  });
  const resumed = page.getByText("Project resumed.", { exact: true });
  const confirm = async () => {
    await resume.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Resume", exact: true })
      .click();
  };
  await banner.waitFor();
  await confirm();
  await resumed.waitFor();
  await banner.waitFor({ state: "hidden" });
  // Someone pauses it again; the next read shows the newer version, so the old confirmation goes.
  d.execute({
    type: "project.configure",
    key: randomUUID(),
    actor: "operator",
    projectId: ids.pausedProject,
    expectedVersion: Number(d.project(ids.pausedProject).version),
    paused: true,
  });
  const pausedVersion = Number(d.project(ids.pausedProject).version);
  await page
    .getByRole("button", { name: "Refresh items", exact: true })
    .click();
  await banner.waitFor();
  await resumed.waitFor({ state: "hidden" });
  await confirm();
  await resumed.waitFor();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.expectedVersion, pausedVersion);
  assert.equal(await page.getByText(/saved elsewhere/).count(), 0);
  assert.equal(d.project(ids.pausedProject).paused, 0);
});

test("reopening Resume project after cancelling uses the version now shown", async (_t, journey) => {
  const { f, ids, page, web } = await start(journey);
  const d = f.service.domain();
  const sent: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      sent.push(request.postDataJSON());
  });
  await page.goto(`${web.origin}/projects/${ids.pausedProject}`);
  const resume = page.getByRole("button", {
    name: "Resume project",
    exact: true,
  });
  const dialog = page.getByRole("alertdialog");
  await resume.waitFor();
  await resume.click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(sent.length, 0);
  // The project changes while it stays paused, and the page reads it.
  const before = Number(d.project(ids.pausedProject).version);
  d.execute({
    type: "project.configure",
    key: randomUUID(),
    actor: "operator",
    projectId: ids.pausedProject,
    expectedVersion: before,
    instructions: "Changed elsewhere",
  });
  const after = Number(d.project(ids.pausedProject).version);
  assert.ok(after > before);
  await page
    .getByRole("button", { name: "Refresh items", exact: true })
    .click();
  await page
    .getByRole("status")
    .filter({ hasText: "Project paused" })
    .waitFor();
  await resume.click();
  await dialog.getByRole("button", { name: "Resume", exact: true }).click();
  await page.getByText("Project resumed.", { exact: true }).waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.expectedVersion, after);
  assert.equal(await page.getByText(/saved elsewhere/).count(), 0);
  assert.equal(d.project(ids.pausedProject).paused, 0);
});

test("a Resume conflict reviewed while the project is still paused resumes with the newer version", async (_t, journey) => {
  const { f, ids, page, web } = await start(journey);
  const d = f.service.domain();
  const sent: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands")
    )
      sent.push(request.postDataJSON());
  });
  await page.goto(`${web.origin}/projects/${ids.pausedProject}`);
  const resume = page.getByRole("button", {
    name: "Resume project",
    exact: true,
  });
  const confirm = async () => {
    await resume.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Resume", exact: true })
      .click();
  };
  await resume.waitFor();
  // Another actor changes the project while it stays paused; this page has not read it.
  const before = Number(d.project(ids.pausedProject).version);
  d.execute({
    type: "project.configure",
    key: randomUUID(),
    actor: "operator",
    projectId: ids.pausedProject,
    expectedVersion: before,
    instructions: "Changed elsewhere",
  });
  const after = Number(d.project(ids.pausedProject).version);
  await confirm();
  const review = page.getByRole("button", {
    name: "Review changes",
    exact: true,
  });
  await review.waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.expectedVersion, before);
  assert.equal(d.project(ids.pausedProject).paused, 1);
  await review.click();
  await review.waitFor({ state: "hidden" });
  await resume.waitFor();
  await confirm();
  await page.getByText("Project resumed.", { exact: true }).waitFor();
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.expectedVersion, after);
  assert.notEqual(sent[1]?.key, sent[0]?.key);
  assert.equal(d.project(ids.pausedProject).paused, 0);
});

test("a row cab acts on next names cab without the operator tone", async (_t, journey) => {
  const { ids, page } = await start(journey, "/tasks?state=all");
  await page.route("**/api/operator/task-list*", async (route) => {
    const response = await route.fetch(),
      json = await response.json();
    for (const task of json.data.tasks)
      if (task.id === ids.running.id)
        task.attention = { codes: ["question-delivery"], count: 1 };
    await route.fulfill({ response, json });
  });
  await page.reload();
  const next = page.locator(
    `.task-list [data-task-id="${ids.running.id}"] .task-next`,
  );
  await next.waitFor();
  assert.equal(await next.getAttribute("data-operator"), null);
  // cab acting is not the amber "you act" tone.
  assert.notEqual(
    await next.evaluate((e) => getComputedStyle(e).color),
    await resolved(page, "color", "var(--attn)"),
  );
});

async function setCatalogLead(
  f: Awaited<ReturnType<typeof createOperatorFixture>>,
  leadProfileId: string | null,
) {
  const d = f.service.domain();
  const project = d.projects().find((p) => p.name === "Service integration");
  assert.ok(project);
  d.execute({
    type: "project.configure",
    key: randomUUID(),
    actor: "operator",
    projectId: String(project.id),
    expectedVersion: Number(project.version),
    leadProfileId,
  });
}

test("task rows show state, next actor and lead from recorded facts without raw identifiers", async (_t, journey) => {
  const { ids, web, page } = await start(
    journey,
    "/tasks?state=all",
    undefined,
    (f) => setCatalogLead(f, null),
  );
  const row = (id: string) => page.locator(`.task-list [data-task-id="${id}"]`);
  await row(ids.importedId).waitFor();
  const leadFacts = async (id: string) =>
    page.evaluate(async (taskId) => {
      const response = await fetch("/api/operator/task-list");
      const body = await response.json();
      return body.data.tasks.find((task: { id: string }) => task.id === taskId);
    }, id);
  const importedFacts = await leadFacts(ids.importedId);
  assert.ok(importedFacts);
  assert.equal(
    importedFacts.lead,
    null,
    "the unbound imported task has no lead",
  );
  assert.equal(
    await row(ids.importedId)
      .locator(".task-lead .agent-chip-name")
      .innerText(),
    "No agent configured",
  );
  const imported = await row(ids.importedId)
    .locator(".task-project-metadata")
    .innerText();
  assert.match(imported, /Service integration/);
  assert.match(imported, /fixture\/source#42/);
  assert.doesNotMatch(imported, /GitHub fixture/);
  assert.equal(
    await row(ids.importedId).locator(".task-source-state").count(),
    0,
  );
  const question = row(ids.question.id);
  assert.match(await question.locator(".task-status").innerText(), /Running/);
  await question
    .getByText("Question needs an answer", { exact: true })
    .waitFor();
  await question
    .getByText("Next: you · answer question", { exact: true })
    .waitFor();
  const questionFacts = await leadFacts(ids.question.id);
  assert.ok(questionFacts);
  const questionLead = question.locator(".task-lead .agent-chip-name");
  assert.equal(questionFacts.lead?.profileId, ids.profileId);
  assert.equal(questionFacts.project.leadProfileId, null);
  assert.equal(await questionLead.innerText(), "Accountable lead");
  // Nobody must act on these: no Next line at all, not a "none" fallback.
  for (const id of [ids.running.id, ids.done, ids.cancelled]) {
    assert.equal(await row(id).locator(".task-next").count(), 0, id);
    assert.doesNotMatch(
      await row(id).innerText(),
      /No operator decision|Next: none/,
    );
  }
  assert.doesNotMatch(await mainText(page), uuidText);
  // The whole row is the title link's target.
  await row(ids.running.id).scrollIntoViewIfNeeded();
  const box = (await row(ids.running.id).boundingBox())!;
  const at = [box.x + box.width - 8, box.y + box.height / 2] as const;
  assert.equal(
    await page.evaluate(
      ([x, y]) => document.elementFromPoint(x, y)?.className,
      at,
    ),
    "small-heading task-title",
  );
  await page.mouse.click(...at);
  await page.waitForURL((u) => u.pathname === `/tasks/${ids.running.id}`);
  await page.goBack();
  await shot(page, "1366-list");

  // The Inbox's Closed tab shows the same rows without raw identifiers.
  await page.goto(`${web.origin}/inbox?tab=closed`);
  await row(ids.done).waitFor();
  assert.doesNotMatch(await mainText(page), uuidText);
  await shot(page, "1366-inbox-closed");

  await page.setViewportSize(phone);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?state=all&ready=any`,
  );
  await row(ids.importedId).waitFor();
  assert.ok(await noPageOverflow(page));
  const narrow = await page.locator(".task-row > *").evaluateAll((es) =>
    es
      .filter((e) => e.textContent?.trim())
      .map((e) => [e.className, e.getBoundingClientRect().width] as const)
      .filter(([c, w]) => w < (String(c).includes("task-status") ? 56 : 100)),
  );
  assert.deepEqual(narrow, []);
  await shot(page, "390-list");
});

/** The column sits inside the board's own scroll area. */
const inBoard = (page: Page, column: string) =>
  page.waitForFunction((id) => {
    // Columns are wider than the board can show at once: some of the column is on screen.
    const board = document
        .querySelector(".board-columns")!
        .getBoundingClientRect(),
      area = document.getElementById(id)!.getBoundingClientRect();
    return area.right > board.left + 40 && area.left < board.right - 40;
  }, `column-${column}`);

test("board headings show every count, with collapsed empty columns and drawn cards", async (_t, journey) => {
  const { ids, web, page, commands } = await start(
    journey,
    "/tasks?view=board&state=all",
  );
  const bar = page.getByRole("toolbar", { name: "Board columns" });
  await page.locator(".board-column").first().waitFor();
  const counts = new Map<string, number>();
  for (const section of await page.locator(".board-column").all()) {
    const column = (await section.getAttribute("id"))!.slice("column-".length);
    const count = Number(
      await section.locator(".board-column-count").innerText(),
    );
    assert.equal(
      await section.locator("[data-task-id]").count(),
      count,
      column,
    );
    counts.set(column, count);
  }
  assert.deepEqual(
    [...counts.keys()],
    ["Draft", "Ready", "In progress", "Waiting", "Needs you", "Closed"],
  );
  const widths = await page
    .locator(".board-column")
    .evaluateAll((es) =>
      es.map(
        (e) =>
          [
            e.getAttribute("data-empty"),
            e.getBoundingClientRect().width,
          ] as const,
      ),
    );
  for (const [empty, width] of widths)
    assert.ok(
      empty ? width >= 140 && width <= 180 : width >= 240,
      `${empty} ${width}`,
    );
  const populated = widths.filter(([empty]) => !empty).map(([, w]) => w);
  assert.ok(Math.max(...populated) - Math.min(...populated) <= 1, "equal");
  await shot(page, "1366-board");

  // Tab reaches a card in an off-screen column and scrolls only the board to it.
  await page
    .locator('[id="column-Needs you"]')
    .getByRole("link")
    .first()
    .focus();
  await inBoard(page, "Needs you");
  await shot(page, "1366-board-later");

  const card = page.locator(`[data-task-id="${ids.question.id}"]`);
  assert.match(
    (await card
      .getByRole("link", { name: "Answer question" })
      .getAttribute("href")) ?? "",
    /^\/inbox\?task=/,
  );
  const source = page
    .locator(`[data-task-id="${ids.importedId}"]`)
    .getByRole("link", { name: /fixture\/source#42/ });
  assert.equal(await source.getAttribute("target"), "_blank");
  assert.match((await source.getAttribute("rel")) ?? "", /noopener/);
  assert.match(await source.innerText(), /opens GitHub/);
  assert.equal(
    await card
      .locator(".task-card")
      .evaluate((e) => getComputedStyle(e).padding),
    "10px",
  );
  assert.doesNotMatch(await mainText(page), uuidText);

  // Keyboard: Tab reaches a card's title and Enter opens the task; Back restores the column.
  await card
    .getByRole("link", { name: "Question requiring action", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => u.pathname === `/tasks/${ids.question.id}`);
  await page.goBack();
  await inBoard(page, "In progress");

  // A failed Inbox read keeps the reasons and drops the action link.
  await page.route("**/api/operator/inbox**", (route) =>
    route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "unavailable", message: "x" } }),
    }),
  );
  try {
    await page.reload();
    await card.waitFor();
    await card.getByText("Question needs an answer", { exact: true }).waitFor();
    assert.equal(
      await card.getByRole("link", { name: "Answer question" }).count(),
      0,
    );
  } finally {
    await page.unroute("**/api/operator/inbox**");
  }

  // Active tasks with only Done added shows the terminal column the filter names.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=Done&ready=any`,
  );
  await page.locator(".board-column").first().waitFor();
  assert.equal(await page.locator(".board-column").count(), 6);
  assert.equal(
    await page.locator("#column-Closed .board-column-count").innerText(),
    "1",
  );
  // The filtered column is on screen without a tab click, and the page itself did not scroll.
  await page.waitForFunction(() => {
    const area = document
        .querySelector(".board-columns")!
        .getBoundingClientRect(),
      column = document
        .querySelector("#column-Closed")!
        .getBoundingClientRect();
    return column.left >= area.left - 1 && column.right <= area.right + 1;
  });
  assert.equal(await page.evaluate(() => scrollY), 0);
  // Nothing but Done matches, so every column but Closed is empty and collapsed.
  const empties = await page
    .locator(".board-column")
    .evaluateAll((es) =>
      es.map(
        (e) =>
          [
            e.id,
            e.getAttribute("data-empty"),
            e.getBoundingClientRect().width,
          ] as const,
      ),
    );
  assert.equal(empties.length, 6);
  for (const [id, empty, width] of empties)
    if (id === "column-Closed") assert.equal(empty, null);
    else {
      assert.equal(empty, "true", id);
      assert.ok(
        width >= 140 && width <= 180,
        `${id} is about 160px, got ${width}px`,
      );
    }
  assert.equal(
    await page.locator("#column-Ready p").innerText(),
    "None ready. Held Ready work is in Waiting.",
  );
  assert.equal(await page.locator("#column-Waiting p").innerText(), "No items");
  await shot(page, "1366-board-collapsed-empty");
  assert.equal(commands(), 0);

  await page.setViewportSize(phone);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=all&ready=any`,
  );
  await bar.waitFor();
  assert.ok(await noPageOverflow(page));
  const tabs = await bar
    .getByRole("button")
    .evaluateAll((es) => es.map((e) => e.getBoundingClientRect()));
  assert.ok(tabs.every((r) => r.height >= 44));
  // The tabs wrap in their own row: all six lie inside the viewport and nothing scrolls.
  assert.ok(
    tabs.every((r) => r.left >= 0 && r.right <= phone.width),
    "every column tab is inside the viewport",
  );
  assert.ok(new Set(tabs.map((r) => Math.round(r.top))).size > 1, "tabs wrap");
  assert.equal(
    await bar.evaluate((e) => e.scrollWidth <= e.clientWidth),
    true,
    "the toolbar does not scroll",
  );
  assert.equal(
    await page.getByRole("button", { name: /^(Previous|Next) column/ }).count(),
    0,
  );
  await bar.getByRole("button", { name: /^Waiting · / }).click();
  assert.equal(await bar.locator('[aria-pressed="true"]').count(), 1);
  assert.deepEqual(
    await page
      .locator(".board-column")
      .evaluateAll((es) =>
        es
          .filter((e) => getComputedStyle(e).display !== "none")
          .map((e) => e.id),
      ),
    ["column-Waiting"],
  );
  await shot(page, "390-board-waiting");
  await bar.getByRole("button", { name: /^In progress · / }).click();
  assert.equal(
    await bar
      .getByRole("button", { name: /^In progress · / })
      .getAttribute("aria-pressed"),
    "true",
  );
  assert.deepEqual(
    await page
      .locator(".board-column")
      .evaluateAll((es) =>
        es
          .filter((e) => getComputedStyle(e).display !== "none")
          .map((e) => e.id),
      ),
    ["column-In progress"],
  );
  assert.ok(
    (await page.locator('[id="column-In progress"] [data-task-id]').count()) >
      0,
    "In progress shows its cards",
  );
  await bar.getByRole("button", { name: /^Needs you · / }).click();
  await shot(page, "390-board-uncertain");

  // Choosing a State on an open Board selects that column without a reload; with the
  // same filter the operator's own tab choice stays.
  const visible = () =>
    page
      .locator(".board-column")
      .evaluateAll((es) =>
        es
          .filter((e) => getComputedStyle(e).display !== "none")
          .map((e) => e.id),
      );
  await page
    .getByRole("combobox", { name: "State", exact: true })
    .selectOption("Waiting");
  await page.waitForURL((u) => u.searchParams.get("state") === "Waiting");
  assert.deepEqual(await visible(), ["column-Waiting"]);
  assert.equal(
    await bar
      .getByRole("button", { name: /^Waiting · / })
      .getAttribute("aria-pressed"),
    "true",
  );
  await bar.getByRole("button", { name: /^Draft · / }).click();
  // Another filter keeps the chosen column.
  await openMoreFilters(page);
  await page.getByLabel("Source").selectOption("local");
  await page.waitForURL((u) => u.searchParams.get("source") === "local");
  assert.deepEqual(await visible(), ["column-Draft"]);
});

/** What `property: value` computes to on a probe element, e.g. a token's colour. */
const resolved = (page: Page, property: string, value: string) =>
  page.evaluate(
    ([property, value]) => {
      const probe = document.createElement("span");
      probe.style.setProperty(property, value);
      probe.style.borderStyle = "solid";
      document.body.append(probe);
      const result = getComputedStyle(probe).getPropertyValue(property);
      probe.remove();
      return result;
    },
    [property, value] as const,
  );
const style = (page: Page, selector: string, property: string) =>
  page
    .locator(selector)
    .first()
    .evaluate(
      (e, property) => getComputedStyle(e).getPropertyValue(property),
      property,
    );

test("board cards follow the frame's anatomy", async (_t, journey) => {
  const { f, ids, page, commands } = await start(journey, "/tasks?view=board");
  // The board states a full global limit; the five running lead turns fill a cap of five.
  f.service.domain().execute({
    type: "capacity.configure",
    key: randomUUID(),
    actor: "operator",
    minimumLeadSlots: 0,
    globalLimit: 5,
    projectOverrides: {},
  });
  await page.reload();
  const card = (id: string) => `[data-task-id="${id}"]`;
  const questionFacts = await page.evaluate(async (taskId) => {
    const response = await fetch("/api/operator/task-list");
    const body = await response.json();
    return body.data.tasks.find((task: { id: string }) => task.id === taskId);
  }, ids.question.id);
  assert.ok(questionFacts);
  assert.equal(questionFacts.lead?.profileId, ids.profileId);
  assert.equal(questionFacts.project.leadProfileId, ids.profileId);
  await page.locator(card(ids.question.id)).waitFor();
  await page
    .locator(card(ids.question.id))
    .getByRole("link", { name: "Answer question" })
    .waitFor();
  const lines = (await page.locator(card(ids.question.id)).innerText())
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // In progress groups Running and Stopping, so the card names its own State.
  assert.deepEqual(lines, [
    "Question requiring action",
    "Running",
    "Service integration · Local item",
    "Question needs an answer",
    // The agent's avatar (its initial) and name.
    "A",
    "Accountable lead",
    "Answer question →",
  ]);
  // The card's response link says what the operator does, so it repeats no "Next: you".
  assert.equal(
    await page.locator(`${card(ids.question.id)} .task-next`).count(),
    0,
  );
  // Capacity is stated once for the board; a card nobody must act on has no Next line.
  assert.equal(await page.getByText(/Capacity is full/).count(), 1);
  assert.equal(await page.locator(".work-capacity").count(), 1);
  assert.equal(
    await page.locator(`${card(ids.running.id)} .task-next`).count(),
    0,
  );
  const footerLead = page.locator(
    `${card(ids.question.id)} .task-card-footer .task-lead .agent-chip-name`,
  );
  const footerResponse = page.locator(
    `${card(ids.question.id)} .task-card-footer .task-request`,
  );
  // Every card names its agent, the default one included.
  assert.equal(await footerLead.innerText(), "Accountable lead");
  assert.ok(await footerResponse.boundingBox());

  // Captured leads remain visible after the project default is removed.
  await setCatalogLead(f, null);
  await page.reload();
  await footerLead.waitFor();
  assert.equal(await footerLead.innerText(), "Accountable lead");
  const [lead, response] = await Promise.all([
    footerLead.boundingBox(),
    footerResponse.boundingBox(),
  ]);
  assert.ok(lead && response);
  assert.ok(
    lead.x + lead.width <= response.x || lead.y + lead.height <= response.y,
  );
  await setCatalogLead(f, ids.profileId);
  await page.reload();
  await footerResponse.waitFor();
  assert.equal(await footerLead.innerText(), "Accountable lead");
  assert.match(
    (await page
      .locator(`${card(ids.question.id)} .task-request`)
      .getAttribute("href")) ?? "",
    /^\/inbox\?task=/,
  );
  assert.equal(
    await page.locator(`${card(ids.question.id)} .task-status`).count(),
    0,
  );
  // A Next line naming another actor stays on a card without the operator's response link.
  const cabNext = (route: Route) =>
    route.fetch().then(async (response) => {
      const json = await response.json();
      for (const task of json.data.tasks)
        if (task.id === ids.running.id)
          task.attention = { codes: ["question-delivery"], count: 1 };
      await route.fulfill({ response, json });
    });
  await page.route("**/api/operator/task-list**", cabNext);
  await page.reload();
  const kept = page.locator(`${card(ids.running.id)} .task-next`);
  await kept.waitFor();
  assert.equal(await kept.getAttribute("data-operator"), null);
  await page.unroute("**/api/operator/task-list**", cabNext);
  await page.reload();
  await page.locator(card(ids.question.id)).waitFor();
  const border = (id: string) =>
    style(page, `${card(id)} .task-card`, "border-top-color");
  assert.equal(
    await border(ids.question.id),
    await resolved(page, "border-top-color", "var(--attn-border)"),
  );
  assert.equal(
    await border(ids.uncertainStop.id),
    await resolved(page, "border-top-color", "var(--risk-border)"),
  );
  assert.equal(
    await border(ids.running.id),
    await resolved(page, "border-top-color", "var(--line-strong)"),
  );

  // Ready-but-blocked work keeps its Ready label in Waiting. A column of one State adds no
  // chip; a column grouping several names each card's own.
  const chip = page.locator(
    `#column-Waiting ${card(ids.waiting)} .task-state[data-column="Ready"]`,
  );
  assert.equal(await chip.innerText(), "Ready");
  assert.equal(await chip.locator("svg").count(), 1);
  assert.equal(await page.locator(`${card(ids.ready)} .task-state`).count(), 0);
  assert.deepEqual(
    await page.locator(`${card(ids.running.id)} .task-state`).allInnerTexts(),
    ["Running"],
  );
  const uncertainChip = page.locator(
    `${card(ids.uncertain.id)} .task-state[data-column="Uncertain"]`,
  );
  assert.equal(await uncertainChip.isVisible(), true);

  // Each heading: symbol, the column word and a mono count of its cards.
  for (const section of await page
    .locator('.board-column:not([data-empty="true"])')
    .all()) {
    const heading = section.locator(".board-column-heading");
    const column = (await section.getAttribute("id"))!.slice("column-".length);
    assert.equal(
      await heading.locator(".board-column-name").innerText(),
      column,
    );
    assert.equal(await heading.locator("svg").count(), 1, column);
    assert.equal(
      Number(await heading.locator(".board-column-count").innerText()),
      await section.locator("[data-task-id]").count(),
      column,
    );
    assert.match(
      await style(
        page,
        `[id="column-${column}"] .board-column-count`,
        "font-family",
      ),
      /Geist Mono/,
    );
  }
  assert.equal(
    await style(page, '[id="column-In progress"] .board-column-name', "color"),
    await resolved(page, "color", "var(--run)"),
  );
  assert.equal(
    await style(page, '[id="column-Needs you"] .board-column-name', "color"),
    await resolved(page, "color", "var(--risk)"),
  );
  assert.equal(
    await style(page, '[id="column-Needs you"]', "border-top-color"),
    await resolved(page, "border-top-color", "var(--risk-border)"),
  );

  // Imported identity in mono, opening GitHub in a new tab.
  const source = page
    .locator(card(ids.importedId))
    .getByRole("link", { name: /fixture\/source#42/ });
  assert.match(
    await source.evaluate((e) => getComputedStyle(e).fontFamily),
    /Geist Mono/,
  );
  assert.equal(await source.getAttribute("target"), "_blank");
  assert.match((await source.getAttribute("rel")) ?? "", /noopener/);
  assert.match(await source.innerText(), /opens GitHub/);
  await shot(page, "1366-board-cards");

  // One column at a time on a phone, so the Uncertain card names its state.
  await page.setViewportSize(phone);
  await page
    .getByRole("toolbar", { name: "Board columns" })
    .getByRole("button", { name: /^Needs you · / })
    .click();
  assert.equal(await uncertainChip.isVisible(), true);
  assert.equal(await uncertainChip.innerText(), "Uncertain");
  assert.equal(commands(), 0);
});

test("board columns keep a readable width and scroll inside the board", async (_t, journey) => {
  const { ids, web, page, commands } = await start(
    journey,
    "/tasks?view=board",
  );
  const bar = page.getByRole("toolbar", { name: "Board columns" });
  await page.locator(`[data-task-id="${ids.question.id}"]`).waitFor();
  const layout = () =>
    page.evaluate(() => {
      const board = document.querySelector<HTMLElement>(".board-columns")!,
        b = board.getBoundingClientRect();
      return {
        scrollWidth: board.scrollWidth,
        clientWidth: board.clientWidth,
        columns: [...board.querySelectorAll<HTMLElement>(".board-column")].map(
          (c) => {
            const r = c.getBoundingClientRect();
            return {
              id: c.id,
              empty: c.dataset.empty === "true",
              width: r.width,
              inside: r.left >= b.left - 1 && r.right <= b.right + 1,
            };
          },
        ),
      };
    });

  // (a) The five populated Active columns keep 240px and scroll inside the board.
  const one = await layout();
  assert.equal(one.columns.length, 5);
  assert.deepEqual(
    one.columns.filter((c) => c.empty).map((c) => c.id),
    [],
  );
  const populated = one.columns.filter((c) => !c.empty);
  assert.ok(populated.every((c) => c.width >= 240));
  const widths = populated.map((c) => c.width);
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `${widths}`);
  assert.ok(one.scrollWidth > one.clientWidth, "board scrolls inside itself");
  assert.ok(await noPageOverflow(page));
  assert.equal(await page.evaluate(() => scrollX), 0);
  await shot(page, "1366-board-all-columns");

  // (b) Six columns overflow into the board, never the page; Back restores its scroll.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=all&ready=any`,
  );
  await page.locator(".board-column").first().waitFor();
  const all = await layout();
  assert.equal(all.columns.length, 6);
  assert.ok(all.scrollWidth > all.clientWidth);
  assert.ok(await noPageOverflow(page));
  const scrolled = await page
    .locator(".board-columns")
    .evaluate(async (board) => {
      board.scrollLeft = board.scrollWidth;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      return board.scrollLeft;
    });
  assert.ok(scrolled > 0);
  await page.waitForFunction(
    (left) => history.state?.board?.scrollLeft === left,
    scrolled,
  );
  const title = page.getByRole("link", { name: "Cancelled work", exact: true });
  await title.click();
  await page.waitForURL((u) => u.pathname.startsWith("/tasks/"));
  await page.goBack();
  await page.locator(".board-column").first().waitFor();
  await page.waitForFunction(
    (left) => document.querySelector(".board-columns")?.scrollLeft === left,
    scrolled,
  );
  await page.waitForFunction(
    () => document.activeElement?.textContent === "Cancelled work",
  );

  // (c) Every empty column is a labelled horizontal column that does not clip its text.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=Done&ready=any`,
  );
  await page.locator(".board-column").first().waitFor();
  const rails = await page.locator(".board-column").evaluateAll((es) =>
    es.map((e) => ({
      id: e.id,
      empty: e.getAttribute("data-empty") === "true",
      width: e.getBoundingClientRect().width,
      count: e.querySelector(".board-column-count")?.checkVisibility(),
      vertical: getComputedStyle(e.querySelector(".board-column-name")!)
        .writingMode,
      clipped:
        e.scrollHeight > e.clientHeight + 1 ||
        [...e.querySelectorAll<HTMLElement>(".board-column-name, p")].some(
          (t) => t.scrollWidth > t.clientWidth + 1,
        ),
    })),
  );
  assert.equal(rails.filter((r) => r.empty).length, 5);
  for (const rail of rails)
    if (rail.empty) {
      assert.ok(rail.width >= 140 && rail.width <= 180, JSON.stringify(rail));
      assert.equal(rail.vertical, "horizontal-tb", rail.id);
      assert.equal(rail.count, true, rail.id);
      assert.equal(rail.clipped, false, rail.id);
    } else assert.ok(rail.id === "column-Closed" && rail.width >= 240);
  assert.equal(
    await page.locator("#column-Ready p").innerText(),
    "None ready. Held Ready work is in Waiting.",
  );
  assert.equal(await page.locator("#column-Waiting p").innerText(), "No items");
  await shot(page, "1366-board-rails");

  // (d) Tablet: the board scrolls inside itself and the link bar reaches Needs you.
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&ready=any`,
  );
  await bar.waitFor();
  const tablet = await layout();
  assert.ok(tablet.scrollWidth > tablet.clientWidth);
  assert.ok(await noPageOverflow(page));
  await bar.getByRole("button", { name: /^Needs you · / }).click();
  await page.waitForFunction(() => {
    const board = document
        .querySelector(".board-columns")!
        .getBoundingClientRect(),
      column = document
        .querySelector('[id="column-Needs you"]')!
        .getBoundingClientRect();
    return column.left >= board.left - 1 && column.right <= board.right + 1;
  });
  // Tabs transition their colours; capture the settled selection.
  const settled = () =>
    page.waitForFunction(() => document.getAnimations().length === 0);
  await settled();
  await shot(page, "1024-board");

  // (e) Phone: selected tab and Uncertain tones, 44px targets and the footer sentence.
  await page.setViewportSize(phone);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&ready=any`,
  );
  await bar.waitFor();
  await bar.getByRole("button", { name: /^Waiting · / }).click();
  // Buttons transition their colours, so wait for the settled value.
  const settles = async (property: string, token: string) => {
    const want = await resolved(page, property, token);
    await page.waitForFunction(
      ([property, want]) =>
        getComputedStyle(
          document.querySelector('.column-tab[aria-pressed="true"]')!,
        ).getPropertyValue(property) === want,
      [property, want] as const,
    );
  };
  await settles("background-color", "var(--overlay)");
  await settles("border-top-color", "var(--accent-border)");
  assert.equal(
    await bar
      .getByRole("button", { name: /^Needs you · / })
      .evaluate((e) => getComputedStyle(e).color),
    await resolved(page, "color", "var(--risk)"),
  );
  const targets = await page
    .locator(".column-tab")
    .evaluateAll((es) => es.map((e) => e.getBoundingClientRect().height));
  assert.ok(
    targets.every((h) => h >= 44),
    `${targets}`,
  );
  assert.equal(await page.locator(".board-footer").count(), 0);
  assert.ok(await noPageOverflow(page));
  await shot(page, "390-board-waiting-tabs");
  await bar.getByRole("button", { name: /^Needs you · / }).click();
  await page
    .locator(`[data-task-id="${ids.uncertain.id}"] .task-state`)
    .getByText("Uncertain")
    .waitFor();
  await settled();
  await shot(page, "390-board-uncertain-chip");
  assert.equal(commands(), 0);
});

test("the board column chips render only below the shell breakpoint", async (_t, journey) => {
  const { ids, web, page, commands } = await start(
    journey,
    "/tasks?view=board&state=all",
  );
  const bar = page.getByRole("toolbar", { name: "Board columns" });
  const cardCount = () => page.locator(".board-columns [data-task-id]").count();
  // A fresh load, so Tab below starts from the top of the page.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=all&ready=any`,
  );
  await page.locator(".board-column").first().waitFor();
  const cards = await cardCount();

  // (a) From 1121px the chips are out of the accessibility tree and the Tab order, while
  // Tab still reaches a card in an off-screen column and only the board scrolls to it.
  assert.equal(page.viewportSize()?.width, 1366);
  assert.equal(await bar.count(), 0);
  assert.equal(await style(page, ".column-navigation", "display"), "none");
  const reached: string[] = [];
  for (let presses = 0; presses < 150; presses++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => ({
      chip: !!document.activeElement?.closest(".column-navigation"),
      text: document.activeElement?.textContent ?? "",
    }));
    assert.equal(at.chip, false, "Tab never lands on a column chip");
    reached.push(at.text);
    if (at.text === "Cancelled work") break;
  }
  assert.equal(reached.at(-1), "Cancelled work", "Tab reaches the last column");
  await inBoard(page, "Closed");
  assert.ok(await noPageOverflow(page));
  assert.equal(await page.evaluate(() => scrollX), 0);

  // (b) Below the breakpoint the chips are back, with every column's count.
  await page.setViewportSize({ width: 1120, height: 800 });
  await bar.waitFor({ state: "visible" });
  const headings = await page
    .locator(".board-column")
    .evaluateAll((es) =>
      es.map(
        (e) =>
          `${e.querySelector(".board-column-name")?.textContent?.trim()} · ${e.querySelector(".board-column-count")?.textContent?.trim()}`,
      ),
    );
  assert.equal(headings.length, 6);
  assert.deepEqual(
    (await bar.getByRole("button").allInnerTexts()).map((t) =>
      t.replace(/\s+/g, " ").trim(),
    ),
    headings,
  );
  await bar.getByRole("button", { name: /^Needs you · / }).click();
  const uncertain = bar.getByRole("button", { name: /^Needs you · / });
  assert.equal(await uncertain.getAttribute("aria-pressed"), "true");

  // (c) Widening to the breakpoint hides them again without losing the board.
  for (const width of [1121, 1366]) {
    await page.setViewportSize({ width, height: 900 });
    await bar.waitFor({ state: "detached" });
    assert.equal(await cardCount(), cards, `${width}px`);
  }

  // (d) Narrowing to the phone restores the operator's selection.
  await page.setViewportSize({ width: 390, height: 844 });
  await bar.waitFor({ state: "visible" });
  assert.equal(await uncertain.getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    await page
      .locator(".board-column")
      .evaluateAll((es) =>
        es
          .filter((e) => getComputedStyle(e).display !== "none")
          .map((e) => e.id),
      ),
    ["column-Needs you"],
  );

  // (e) Beside the sidebar, the five Active columns overflow the board: Tab still reaches Needs you.
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&ready=any`,
  );
  await page.locator(".board-column").first().waitFor();
  assert.equal(await bar.count(), 0);
  await page
    .getByRole("link", { name: "Uncertain execution", exact: true })
    .focus();
  await page.waitForFunction(() => {
    const board = document
      .querySelector(".board-columns")!
      .getBoundingClientRect();
    const link = document.activeElement!.getBoundingClientRect();
    return link.left >= board.left - 1 && link.left < board.right;
  });
  assert.ok(await noPageOverflow(page));
  assert.equal(commands(), 0);
});

test("phone board keeps the selects in one row and wraps the column tabs beneath", async (_t, journey) => {
  const { ids, web, page, commands } = await start(
    journey,
    "/tasks?view=board&state=all",
  );
  await page.setViewportSize(phone);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=all&ready=any`,
  );
  const bar = page.getByRole("toolbar", { name: "Board columns" }),
    state = page.getByRole("combobox", { name: "State", exact: true }),
    row = page.locator(".work-filters"),
    refresh = page.getByRole("button", { name: "Refresh items", exact: true });
  await bar.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const inRow = async (name: string | RegExp) => {
    const chip = bar.getByRole("button", { name }),
      [r, c] = await Promise.all([
        row.evaluate((e) => e.getBoundingClientRect().toJSON()),
        chip.evaluate((e) => e.getBoundingClientRect().toJSON()),
      ]);
    return c.left >= r.left - 1 && c.right <= r.right + 1;
  };

  // (1) The State select leads; the tabs wrap in a row of their own below it, and neither
  // the row nor the page scrolls sideways.
  const tops = await Promise.all(
    [state, bar.getByRole("button")].map((l) =>
      l.evaluateAll((es) => es.map((e) => e.getBoundingClientRect().top)),
    ),
  ).then((groups) => groups.flat());
  const stateRect = await state.evaluate((e) =>
    e.getBoundingClientRect().toJSON(),
  );
  assert.ok(
    (await bar
      .getByRole("button")
      .first()
      .evaluate((e) => e.getBoundingClientRect().top)) >= stateRect.bottom,
    "tabs sit below the select",
  );
  const scroller = await row.evaluate((e) => ({
    overflowX: getComputedStyle(e).overflowX,
    scrolls: e.scrollWidth > e.clientWidth,
  }));
  assert.deepEqual(scroller, { overflowX: "visible", scrolls: false });
  assert.ok(await noPageOverflow(page));

  // (2) The first card is on the first screen.
  await bar.getByRole("button", { name: /^Waiting · / }).click();
  const title = page.locator(
    ".board-columns .selected-column [data-task-id] .task-title",
  );
  assert.ok((await title.count()) >= 1, "the Waiting column holds a card");
  // Three rows of 44px tabs fill the first screen's toolbar: every tab is on it and the
  // Waiting column's cards follow below.
  const tabBottom = await bar
    .getByRole("button")
    .evaluateAll((es) =>
      Math.max(...es.map((e) => e.getBoundingClientRect().bottom)),
    );
  assert.ok(tabBottom <= 844, `tabs end at ${tabBottom}`);

  // (3) The pressed chip is fully visible, and the switch and Refresh share the next line.
  const waiting = bar.getByRole("button", { name: /^Waiting · / });
  assert.equal(await waiting.getAttribute("aria-pressed"), "true");
  assert.ok(await inRow(/^Waiting · /));
  const second = await Promise.all(
    [
      page.getByRole("button", { name: "List", exact: true }),
      page.getByRole("button", { name: "Board", exact: true }),
      refresh,
    ].map((c) => c.evaluate((e) => e.getBoundingClientRect().top)),
  );
  assert.ok(Math.max(...second) - Math.min(...second) <= 1, `${second}`);
  assert.ok(Math.min(...second) > Math.max(...tops));

  // (4) The last chip can be chosen and stays fully visible.
  await bar.getByRole("button", { name: /^Closed · / }).click();
  const last = bar.getByRole("button", { name: /^Closed · / });
  assert.equal(await last.getAttribute("aria-pressed"), "true");
  assert.ok(await inRow(/^Closed · /));
  assert.ok(await noPageOverflow(page));
  assert.equal(
    await page
      .locator(`.selected-column [data-task-id="${ids.cancelled}"]`)
      .count(),
    1,
  );

  // (5) Crossing the 759/760 boundary moves the chips, never duplicates them or loses the column.
  for (const [width, inToolbar] of [
    [760, false],
    [759, true],
    [761, false],
    [390, true],
  ] as const) {
    await page.setViewportSize({ width, height: 844 });
    await page.waitForFunction(
      ([want]) =>
        document.querySelectorAll(".work-filters .column-navigation").length ===
        (want ? 1 : 0),
      [inToolbar] as const,
    );
    assert.equal(await bar.count(), 1, `${width}px`);
    assert.equal(await refresh.count(), 1, `${width}px`);
    assert.equal(
      await page.locator(".task-board > .column-navigation").count(),
      inToolbar ? 0 : 1,
      `${width}px`,
    );
    assert.equal(
      await bar
        .getByRole("button", { name: /^Closed · / })
        .getAttribute("aria-pressed"),
      "true",
      `${width}px`,
    );
    assert.ok(await noPageOverflow(page), `${width}px`);
  }
  assert.ok(await inRow(/^Closed · /));

  // (6) A State change keeps focus on the select and re-points the chips.
  await state.focus();
  await state.selectOption("Paused");
  await bar.getByRole("button", { name: /^Waiting · / }).waitFor();
  assert.equal(
    await page.evaluate(() =>
      document.activeElement?.getAttribute("aria-label"),
    ),
    "State",
  );
  assert.equal(
    await bar
      .getByRole("button", { name: /^Waiting · / })
      .getAttribute("aria-pressed"),
    "true",
  );
  assert.ok(await inRow(/^Waiting · /));
  assert.equal(await bar.count(), 1);

  // A fresh load that opens a later column fits its chip once the fonts have settled.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&state=Paused&ready=any`,
  );
  await bar.waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => {
    const chip = document.querySelector('.column-tab[aria-pressed="true"]')!,
      row = document.querySelector(".work-filters")!;
    const c = chip.getBoundingClientRect(),
      r = row.getBoundingClientRect();
    return c.left >= r.left - 1 && c.right <= r.right + 1;
  });

  // (7) Refresh tasks is the one refresh and still rereads the workspace.
  const read = page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/api/operator/workspace",
  );
  await refresh.click();
  await read;

  // (8) The project route has no Project select.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&ready=any`,
  );
  await bar.waitFor();
  assert.equal(
    await page.getByRole("combobox", { name: "Project", exact: true }).count(),
    0,
  );
  assert.equal(
    await page.locator(".work-filters .column-navigation").count(),
    1,
  );
  const [stateBox, firstTab] = await Promise.all([
    state.evaluate((e) => e.getBoundingClientRect().bottom),
    bar
      .getByRole("button")
      .first()
      .evaluate((e) => e.getBoundingClientRect().top),
  ]);
  assert.ok(firstTab >= stateBox, "the tabs wrap below the State select");

  // (9) List has no chip slot and keeps its visible count.
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=list&ready=any`,
  );
  await page.locator(".task-row").first().waitFor();
  assert.equal(await page.locator(".work-columns").count(), 0);
  assert.equal(await bar.count(), 0);
  assert.ok(await page.locator(".work-count").isVisible());
  assert.equal(commands(), 0);
});

test("attention summary names the uncertain or stopping task and links to the Inbox", async (_t, journey) => {
  const { ids, web, page } = await start(journey);
  const summary = page.getByRole("region", {
    name: "Attention summary",
    exact: true,
  });
  await summary.waitFor();
  const text = await summary.innerText();
  assert.match(text, /^Inspect execution · /);
  // The requester of the matching Inbox request, as on Overview; never the task lead.
  assert.match(text, /Execution may still be active; ownership stays held\./);
  assert.doesNotMatch(text, /Responsibility unknown|Accountable lead/);
  assert.equal(await summary.locator("[data-task-id]").count(), 0);
  const action = summary.getByRole("link", {
    name: "Inspect execution",
    exact: true,
  });
  assert.match(
    (await action.getAttribute("href")) ?? "",
    /^\/tasks\/[0-9a-f-]{36}\?section=decisions$/,
  );
  const navCount = await page
    .locator('.sidebar a[href="/inbox"] .nav-count')
    .innerText();
  const inbox = summary.getByRole("link", { name: /^Inbox/ });
  assert.equal(
    (await inbox.innerText()).replace(/\s+/g, " ").trim(),
    `Inbox · ${navCount}`,
  );
  assert.equal(await inbox.getAttribute("href"), "/inbox");
  const list = await taskIds(page);
  await shot(page, "1366-tasks-attention-bar");
  // Like the Inbox, it lands on the task's decision card with the hold lines in view.
  await action.click();
  const card = page.locator("section#decisions");
  await card.getByRole("list", { name: "Also held", exact: true }).waitFor();
  const box = await card.boundingBox();
  assert.ok(box && box.y >= 0 && box.y < (page.viewportSize()?.height ?? 0));
  await page.goBack();
  await summary.waitFor();
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await summary.waitFor();
  assert.deepEqual(await taskIds(page), list);

  // Scoped to the project; the Inbox number stays global.
  await page.goto(`${web.origin}/projects/${ids.projectId}`);
  await summary.waitFor();
  await page.locator('.sidebar a[href="/inbox"] .nav-count').waitFor();
  assert.equal(
    await summary
      .getByRole("link", { name: /^Inbox/ })
      .innerText()
      .then((t) => t.replace(/\s+/g, " ").trim()),
    `Inbox · ${navCount}`,
  );
  // Without uncertain tasks the bar names the Stopping one; without either it is absent.
  const without = (
    drop: (t: {
      execution: { state: string };
      attention: { codes: string[] };
    }) => boolean,
  ) =>
    page.route("**/api/operator/task-list", async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      body.data.tasks = body.data.tasks.filter(
        (t: Parameters<typeof drop>[0]) => !drop(t),
      );
      await route.fulfill({ response, json: body });
    });
  await without(
    (t) =>
      t.execution.state === "uncertain" ||
      t.attention.codes.includes("execution-uncertain"),
  );
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=list&ready=any`,
  );
  await summary.getByText(/^Stopping · Normal Stop observation/).waitFor();
  await summary.getByRole("link", { name: "Open item", exact: true }).waitFor();
  await page.unroute("**/api/operator/task-list");
  await without(
    (t) =>
      t.execution.state === "uncertain" ||
      t.execution.state === "stopping" ||
      t.attention.codes.includes("execution-uncertain"),
  );
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=list&ready=any`,
  );
  await page.locator(".task-list [data-task-id]").first().waitFor();
  assert.equal(await summary.count(), 0);
  await page.unroute("**/api/operator/task-list");

  await page.setViewportSize(phone);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=board&ready=any`,
  );
  await summary.waitFor();
  assert.ok(await noPageOverflow(page));
  await shot(page, "390-board-attention-bar");
});

test("the Updated line shows the last successful read and keeps it through a failed refresh", async (_t, journey) => {
  const { ids, web, page } = await start(journey, "/tasks");
  const label = (at: number) =>
    page.evaluate((t) => {
      const d = new Date(t);
      return `Updated ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }, at);
  // Reads are reported at a fixed instant, so the line is predictable whatever the local clock.
  const first = Date.UTC(2026, 9, 17, 15, 47, 10);
  const second = first + 60_000;
  let observedAt = first;
  const answerWith = async (route: import("playwright").Route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), observedAt },
    });
  };
  await page.route("**/api/operator/task-list", answerWith);
  await page.goto(
    `${web.origin}/projects/${ids.projectId}?view=list&ready=any`,
  );
  const line = page.locator("main p.metadata", { hasText: /^Updated / });
  const refresh = page.getByRole("button", {
    name: "Refresh items",
    exact: true,
  });
  await page.getByText(await label(first), { exact: true }).waitFor();
  assert.equal(await line.count(), 1);

  await page.unroute("**/api/operator/task-list");
  await page.route("**/api/operator/task-list", (route) =>
    route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "unavailable", message: "Tasks unavailable" },
      }),
    }),
  );
  await refresh.click();
  await page
    .getByText("Refresh failed. Showing the last fetched data.", {
      exact: true,
    })
    .waitFor();
  assert.equal(await line.innerText(), await label(first));

  await page.unroute("**/api/operator/task-list");
  observedAt = second;
  await page.route("**/api/operator/task-list", answerWith);
  await refresh.click();
  await page.getByText(await label(second), { exact: true }).waitFor();
  assert.equal(
    await page
      .getByText("Refresh failed. Showing the last fetched data.")
      .count(),
    0,
  );
});
