import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { builtInProject } from "../../src/core/project-names.js";
import { readinessSchema } from "../../src/operator/readiness.js";
import {
  browserSuite,
  captureBrowserEvidence,
  type BrowserJourney,
} from "../fixtures/browser-diagnostics.js";
const test = browserSuite("operator-account-browser");
import { chromium, type Browser, type Page } from "playwright";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { unpairedBadges } from "../fixtures/operator-settings.js";
import { settleGhRead } from "../fixtures/setup-browser.js";
import {
  addProfile,
  addProject,
  addTask,
  reenterHome,
  startFirstTurn,
} from "../fixtures/operator-first-run.js";

const viewports = [
  { name: "desktop", width: 1366, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const;

/** One fixture, web service and browser page per journey. */
async function launch(
  journey: BrowserJourney,
  viewport: { width: number; height: number },
  colorScheme: "light" | "dark" = "light",
) {
  const f = await journey.start("fixture.create", () =>
    createOperatorFixture(
      undefined,
      undefined,
      journey.fixtureOptions,
      undefined,
      {
        runtimeHarnesses: ["codex", "claude"],
        resolveExecutable: async () => true,
      },
    ),
  );
  let browser: Browser | undefined;
  journey.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  const web = await journey.start("fixture.web", () => f.startWeb());
  browser = await journey.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({ viewport, colorScheme });
  journey.observe(page);
  page.setDefaultTimeout(5000);
  return { f, web, page };
}

async function submitPassword(page: Page, password: string) {
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: /^Sign in/ }).click();
}

for (const viewport of viewports)
  test(`sign-in layout, failure, pending and success ${viewport.name}`, async (_t, journey) => {
    const { web, page } = await launch(journey, viewport);
    await page.goto(`${web.origin}/login`);
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    assert.equal(await page.locator(".sidebar").count(), 0);
    const layout = await page.evaluate(() => {
      const box = (selector: string) => {
        const element = document.querySelector<HTMLElement>(selector);
        if (!element) throw Error(`missing ${selector}`);
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          size: style.fontSize,
          weight: style.fontWeight,
        };
      };
      return {
        content: box(".login-content"),
        wordmark: box(".wordmark"),
        heading: box(".login-content h1"),
        form: box(".login-content form"),
        button: box(".login-content form button"),
        fieldGap: getComputedStyle(
          document.querySelector(".login-content .field") as Element,
        ).rowGap,
        viewportHeight: innerHeight,
        viewportWidth: innerWidth,
      };
    });
    assert.equal(layout.fieldGap, "8px", "label sits 8px above its field");
    assert.equal(layout.wordmark.size, "16px");
    assert.equal(layout.wordmark.weight, "500");
    assert.equal(layout.heading.size, "18px");
    assert.equal(layout.heading.weight, "600");
    await page.getByText("Your operator workspace.", { exact: true }).waitFor();
    assert.equal(
      layout.content.width,
      viewport.width === 390 ? 350 : 360,
      "content width",
    );
    if (viewport.width === 390)
      assert.equal(layout.content.x, 20, "20px phone gutter");
    assert.ok(
      Math.abs(
        layout.content.y +
          layout.content.height / 2 -
          layout.viewportHeight / 2,
      ) <= 4,
      "content is vertically centred",
    );
    assert.equal(layout.button.width, layout.form.width, "full-width button");
    assert.equal(layout.button.height, viewport.width === 390 ? 44 : 32);
    await captureBrowserEvidence(page, `${viewport.name}-signin`);

    // Failure: one generic message, cleared field, focus returned, aria state.
    await submitPassword(page, "wrong");
    const alert = page.getByRole("alert");
    await alert.waitFor();
    assert.equal(await alert.innerText(), "Sign in failed. Try again.");
    const field = page.getByLabel("Password", { exact: true });
    assert.equal(await field.inputValue(), "");
    assert.equal(await field.getAttribute("aria-invalid"), "true");
    assert.ok(await field.getAttribute("aria-describedby"));
    assert.equal(
      await field.evaluate((el) => el === document.activeElement),
      true,
      "focus returns to the password field",
    );
    await captureBrowserEvidence(page, `${viewport.name}-signin-failed`);

    // A lockout response reveals nothing beyond the generic message.
    await page.route("**/api/operator/login", (route) =>
      route.fulfill({
        status: 429,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "rate-limited",
            message: "Account locked after 5 failed attempts",
          },
        }),
      }),
    );
    await submitPassword(page, "wrong again");
    await page.getByRole("alert").waitFor();
    assert.equal(
      await page.getByRole("alert").innerText(),
      "Sign in failed. Try again.",
    );
    assert.doesNotMatch(
      await page.locator("body").innerText(),
      /lock|attempt/i,
    );
    await page.unroute("**/api/operator/login");

    // Pending keeps the value, disables the field and button.
    // A failed assertion must not leave the held request blocking cleanup.
    let release: () => void = () => {};
    try {
      const held = new Promise<void>((resolve) => (release = resolve));
      await page.route("**/api/operator/login", async (route) => {
        await held;
        await route.continue();
      });
      await submitPassword(page, web.password);
      const pending = page.getByRole("button", { name: "Signing in…" });
      await pending.waitFor();
      assert.equal(await pending.isDisabled(), true);
      assert.equal(await field.isDisabled(), true);
      assert.equal(await field.inputValue(), web.password);
      await captureBrowserEvidence(page, `${viewport.name}-signin-pending`);
      release();
      await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, "/inbox");
    } finally {
      release();
    }
  });

for (const viewport of viewports)
  test(`expired session returns to sign-in at the same address ${viewport.name}`, async (_t, journey) => {
    const { f, web, page } = await launch(journey, viewport);
    const projectId = randomUUID();
    f.service.domain().execute({
      type: "project.create",
      actor: "operator",
      key: randomUUID(),
      projectId,
      name: "Expiry project",
      leadProfileId: null,
    });
    // Cold visit: sign-in without any expiry text.
    await page.goto(`${web.origin}/tasks`);
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    assert.equal(await page.getByText(/session expired/i).count(), 0);
    await submitPassword(page, web.password);
    await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
    const optionsUrl = (id: string) =>
      `${web.origin}/api/operator/projects/${id}/composer-options`;
    // A new item belongs to the built-in project until another is chosen.
    const initialOptions = page.waitForResponse(optionsUrl(builtInProject.id));
    await page.goto(`${web.origin}/tasks/new`);
    assert.equal((await initialOptions).status(), 200);
    assert.equal(
      await page.getByLabel("Project", { exact: true }).inputValue(),
      builtInProject.id,
    );
    const title = page.getByLabel("Item title");
    await title.fill("Private draft title that must not survive expiry");
    f.advanceClock(61_000);
    // Choosing a project reads its options.
    const expiredOptions = page.waitForResponse(optionsUrl(projectId));
    await page.getByLabel("Project", { exact: true }).selectOption(projectId);
    assert.equal((await expiredOptions).status(), 401);
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    const notice = page.getByRole("status");
    await notice
      .getByText("Your session expired. Sign in to continue.")
      .waitFor();
    await notice.getByText("Private state cleared", { exact: true }).waitFor();
    await notice
      .getByText(
        "Unsent local drafts and private reading/navigation state were cleared under the existing session rules.",
      )
      .waitFor();
    await notice
      .getByText(
        "Unfinished item input is offered for recovery on this device.",
      )
      .waitFor();
    assert.equal(new URL(page.url()).pathname, "/tasks/new");
    assert.equal(f.service.domain().tasks(projectId).length, 0);
    assert.doesNotMatch(await page.content(), /Private draft title/);
    await captureBrowserEvidence(page, `${viewport.name}-signin-expired`);
    await submitPassword(page, web.password);
    // Existing on-device recovery: unfinished composer input is offered, never restored silently.
    await page
      .getByRole("button", { name: "Discard unfinished input", exact: true })
      .click();
    assert.equal(new URL(page.url()).pathname, "/tasks/new");
    assert.equal(await page.getByLabel("Item title").inputValue(), "");
    assert.equal(await page.getByText(/session expired/i).count(), 0);
  });

for (const viewport of viewports)
  test(`unknown addresses render Page not found inside the shell ${viewport.name}`, async (_t, journey) => {
    const { web, page } = await launch(journey, viewport);
    // Signed out: sign-in first, then the same address shows Page not found.
    await page.goto(`${web.origin}/no-such-page`);
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    await submitPassword(page, web.password);
    const heading = page.getByRole("heading", {
      name: "Page not found",
      exact: true,
    });
    await heading.waitFor();
    assert.equal(new URL(page.url()).pathname, "/no-such-page");

    const response = await page.goto(`${web.origin}/no-such-page`);
    assert.equal(response?.status(), 404);
    await heading.waitFor();
    await page
      .getByText(
        "This address doesn't match a cab page. Nothing was changed.",
        { exact: true },
      )
      .waitFor();
    if (viewport.width === 390)
      await page
        .getByRole("button", { name: "Projects and navigation" })
        .waitFor();
    else await page.locator(".sidebar").waitFor();
    assert.equal(await page.locator('[aria-current="page"]').count(), 0);
    assert.equal(
      await page.getByRole("button", { name: "Refresh", exact: true }).count(),
      0,
    );
    assert.equal(
      await page.getByRole("link", { name: /Open existing/ }).count(),
      0,
    );
    assert.equal(await page.locator("main h1").count(), 1);
    assert.ok(
      (await page.evaluate(() => document.documentElement.scrollWidth)) <=
        (await page.evaluate(() => document.documentElement.clientWidth)),
      "no horizontal scroll",
    );
    await captureBrowserEvidence(page, `${viewport.name}-not-found`);
    await page.getByRole("link", { name: "Go to Inbox", exact: true }).click();
    await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/inbox");
    assert.equal(await page.title(), "Inbox · cab");

    // A well-formed address for a task that does not exist names the task, not projects.
    await page.goto(`${web.origin}/tasks/${randomUUID()}`);
    await page.getByText("Item not found.", { exact: true }).waitFor();
    assert.equal(await page.title(), "Item · cab");

    // Signed in, /login lands on Overview.
    await page.goto(`${web.origin}/login`);
    await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/inbox");
  });

test("a malformed project id renders Page not found without a task action", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[0]);
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  await page.goto(`${web.origin}/projects/not-a-uuid`);
  await page
    .getByRole("heading", { name: "Page not found", exact: true })
    .waitFor();
  await page.getByRole("link", { name: "Go to Inbox", exact: true }).waitFor();
  assert.equal(
    await page.getByRole("link", { name: "New item", exact: true }).count(),
    0,
  );
});

test("an unknown settings address keeps the phone menu header, not a detail header", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[1]);
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  await page.goto(`${web.origin}/settings/typo`);
  await page
    .getByRole("heading", { name: "Page not found", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Projects and navigation" }).waitFor();
  assert.equal(await page.getByRole("link", { name: /^Back to/ }).count(), 0);
});

const menuNames = async (menu: import("playwright").Locator) =>
  (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim());

test("desktop account menu: pointer, keyboard, pending and unknown-outcome sign-out", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[0]);
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  const sidebar = page.locator(".sidebar");
  const trigger = page.getByRole("button", {
    name: "Operator account",
    exact: true,
  });

  // Closed: only the trigger, with avatar, name and a decorative chevron.
  assert.equal(await trigger.locator(".account-avatar").innerText(), "OP");
  assert.match(await trigger.innerText(), /Operator/);
  assert.equal(await trigger.locator("svg[aria-hidden='true']").count(), 1);
  assert.equal(await trigger.getAttribute("aria-haspopup"), "menu");
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  assert.equal(
    await sidebar.getByRole("link", { name: "Settings" }).count(),
    0,
  );
  assert.equal(
    await sidebar.getByRole("button", { name: "Sign out" }).count(),
    0,
  );

  // Pointer: opens with the label and three items; an outside press closes it.
  await trigger.click();
  const menu = page.getByRole("menu");
  await menu.waitFor();
  await menu.getByText("Signed in as Operator", { exact: true }).waitFor();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  assert.equal(
    await menu
      .getByRole("menuitem", { name: "Settings", exact: true })
      .getAttribute("href"),
    "/settings",
  );
  // Runtime is reached from Settings, not from the account menu.
  assert.equal(
    await menu.getByRole("menuitem", { name: "Runtime", exact: true }).count(),
    0,
  );
  assert.equal(
    await menu
      .getByRole("menuitem", { name: "Getting started", exact: true })
      .getAttribute("href"),
    "/getting-started",
  );
  await menu.getByRole("menuitem", { name: "Sign out", exact: true }).waitFor();
  assert.deepEqual(
    (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim()),
    ["Settings", "Getting started", "Sign out"],
  );
  await captureBrowserEvidence(page, "desktop-account-menu");
  await page.locator("main h1").click();
  await menu.waitFor({ state: "detached" });

  // A pointer-opened menu keeps focus on the trigger; Tab leaves it and closes the menu.
  await trigger.click();
  await menu.waitFor();
  await page.keyboard.press("Tab");
  await menu.waitFor({ state: "detached" });
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");

  // Keyboard.
  await page.getByRole("link", { name: "New project", exact: true }).focus();
  await page.keyboard.press("Tab");
  assert.equal(
    await trigger.evaluate((el) => el === document.activeElement),
    true,
  );
  const focused = () =>
    page.evaluate(() => document.activeElement?.textContent?.trim());
  await page.keyboard.press("Enter");
  await menu.waitFor();
  assert.equal(await focused(), "Settings");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "Getting started");
  for (const theme of ["System", "Light", "Dark"]) {
    await page.keyboard.press("ArrowDown");
    assert.equal(await focused(), theme);
  }
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "Sign out");
  await page.keyboard.press("ArrowDown");
  assert.equal(await focused(), "Settings", "wraps to the first item");
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused(), "Sign out", "wraps to the last item");
  await page.keyboard.press("ArrowUp");
  assert.equal(await focused(), "Dark");
  await page.keyboard.press("Home");
  assert.equal(await focused(), "Settings");
  await page.keyboard.press("End");
  assert.equal(await focused(), "Sign out");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.equal(
    await trigger.evaluate((el) => el === document.activeElement),
    true,
  );
  assert.equal(await trigger.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("ArrowUp");
  await menu.waitFor();
  assert.equal(await focused(), "Sign out", "ArrowUp opens on the last item");
  // Tab closes the menu and moves on past the trigger; it does not hold focus there.
  await page.keyboard.press("Tab");
  await menu.waitFor({ state: "detached" });
  const position = () =>
    trigger.evaluate((el) => {
      const active = document.activeElement;
      return {
        isTrigger: active === el,
        after: Boolean(
          active &&
            el.compareDocumentPosition(active) &
              Node.DOCUMENT_POSITION_FOLLOWING,
        ),
        before: Boolean(
          active &&
            el.compareDocumentPosition(active) &
              Node.DOCUMENT_POSITION_PRECEDING,
        ),
      };
    });
  assert.deepEqual(
    await position(),
    { isTrigger: false, after: true, before: false },
    "Tab lands on the next focusable element after the trigger",
  );
  // Shift+Tab from a keyboard-opened menu lands on the element before the trigger.
  await trigger.focus();
  await page.keyboard.press("ArrowUp");
  await menu.waitFor();
  assert.equal(await focused(), "Sign out");
  await page.keyboard.press("Shift+Tab");
  await menu.waitFor({ state: "detached" });
  assert.deepEqual(
    await position(),
    { isTrigger: false, after: false, before: true },
    "Shift+Tab lands on the previous focusable element before the trigger",
  );
  assert.equal(await focused(), "New project");
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await menu.waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/getting-started");
  await menu.waitFor({ state: "detached" });
  await page.keyboard.press("Tab");
  assert.equal(
    await menu.count(),
    0,
    "history navigation leaves the menu closed",
  );
  // Reopening after history navigation still lists the three entries.
  await trigger.click();
  assert.equal(await menu.getByRole("menuitem").count(), 3);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });

  // Pending sign-out keeps the menu open and the item disabled.
  // A failed assertion must not leave the held request blocking cleanup.
  let release: () => void = () => {};
  try {
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/operator/logout", async (route) => {
      await held;
      await route.continue();
    });
    await trigger.click();
    await menu.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    const pending = menu.getByRole("menuitem", { name: "Signing out…" });
    await pending.waitFor();
    assert.equal(await pending.getAttribute("aria-disabled"), "true");
    await captureBrowserEvidence(page, "desktop-account-menu-signing-out");
    release();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    await page.unroute("**/api/operator/logout");

    // Unknown outcome: the status check keeps the session and Sign out can be retried.
    await submitPassword(page, web.password);
    await trigger.waitFor();
    await page.route("**/api/operator/logout", (route) => route.abort());
    await trigger.click();
    await menu.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    // One warning in the shell, with no receipt and no Details.
    const warning = page.getByRole("alert").filter({
      hasText: "We couldn't sign you out. You're still signed in.",
    });
    await warning.waitFor();
    assert.equal(await page.getByText(/couldn't sign you out/).count(), 1);
    assert.equal(await warning.getByText("Details").count(), 0);
    await page.unroute("**/api/operator/logout");
    await trigger.click();
    assert.equal(
      await menu
        .getByRole("menuitem", { name: "Sign out", exact: true })
        .isEnabled(),
      true,
    );
    await menu.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();

    // Unknown outcome that did sign out: the re-read finds no session, and that is success.
    await submitPassword(page, web.password);
    await trigger.waitFor();
    await page.route("**/api/operator/logout", async (route) => {
      await route.fetch();
      await route.abort();
    });
    await trigger.click();
    await menu.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    assert.equal(await page.getByText(/couldn't sign you out/).count(), 0);
    await page.unroute("**/api/operator/logout");
  } finally {
    release();
  }
});

test("phone drawer shows the account group with Settings, Getting started and Sign out", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[1]);
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  const open = () =>
    page.getByRole("button", { name: "Projects and navigation" }).click();
  await open();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Signed in as Operator", { exact: true }).waitFor();
  for (const name of ["Settings", "Getting started"]) {
    const row = dialog.getByRole("link", { name, exact: true });
    assert.ok(
      (await row.evaluate((el) => el.getBoundingClientRect().height)) >= 44,
      `${name} row is a phone target`,
    );
  }
  assert.ok(
    (await dialog
      .getByRole("button", { name: "Sign out", exact: true })
      .evaluate((el) => el.getBoundingClientRect().height)) >= 44,
  );
  await captureBrowserEvidence(page, "phone-account-drawer");
  assert.equal(
    await dialog.getByRole("link", { name: "Runtime", exact: true }).count(),
    0,
  );
  await dialog.getByRole("link", { name: "Settings", exact: true }).click();
  await page.waitForURL(/\/settings\/(?:projects|readiness)$/);
  // Runtime stays reachable from the Settings sections, and Back returns to Settings.
  await page.getByRole("button", { name: /^Sections · / }).click();
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("link", { name: "Runtime & recovery", exact: true })
    .click();
  await page.waitForURL("**/settings/runtime");
  const back = page.getByRole("link", {
    name: "Back to Settings",
    exact: true,
  });
  await back.click();
  await page.waitForURL(/\/settings\/(?:projects|readiness)$/);
  await open();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
});

test("Getting started: menu entry, Dismiss and its undo, and Home after the first turn", async (_t, journey) => {
  const { f, web, page } = await launch(journey, viewports[0]);
  const commands: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/api/operator/commands"))
      commands.push(String(r.postDataJSON()?.type));
  });
  const claudeLogin = { unavailable: false };
  await routeReadiness(page, { pass: true }, claudeLogin);
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  const checklist = page.getByRole("region", { name: "Get cab running" });
  await checklist.waitFor();
  const trigger = page.getByRole("button", {
    name: "Operator account",
    exact: true,
  });
  const menu = page.getByRole("menu");
  await trigger.click();
  await menu
    .getByRole("menuitem", { name: "Getting started", exact: true })
    .click();
  await page.waitForURL("**/getting-started");
  await page
    .getByRole("heading", { name: "Getting started", exact: true })
    .waitFor();
  // Next is the one checklist state without a symbol: it is the call to act, not a state.
  assert.deepEqual(await unpairedBadges(checklist, /^Next$/), []);
  // A lost reply is an unknown outcome; Check whether it saved resends it exactly.
  await page.route("**/api/operator/commands", (route) => route.abort());
  await checklist.getByRole("button", { name: "Dismiss", exact: true }).click();
  const check = checklist.getByRole("button", {
    name: "Check whether it saved",
  });
  await check.waitFor();
  assert.equal(
    await checklist.getByRole("button", { name: "Dismiss" }).count(),
    0,
  );
  await page.unroute("**/api/operator/commands");
  await check.click();
  await checklist
    .getByText(
      "Getting started dismissed. Show it again from the account menu.",
      { exact: true },
    )
    .waitFor();
  assert.equal(f.service.domain().gettingStartedDismissed(), true);
  await trigger.click();
  await menu
    .getByRole("menuitem", { name: "Show getting started", exact: true })
    .waitFor();
  assert.deepEqual(await menuNames(menu), [
    "Settings",
    "Show getting started",
    "Sign out",
  ]);
  assert.equal(
    await menu
      .getByRole("menuitem", { name: "Getting started", exact: true })
      .count(),
    0,
  );
  await captureBrowserEvidence(page, "desktop-getting-started-dismissed");
  await menu
    .getByRole("menuitem", { name: "Show getting started", exact: true })
    .click();
  await checklist
    .getByText("Getting started is back in the account menu.", {
      exact: true,
    })
    .waitFor();
  assert.equal(f.service.domain().gettingStartedDismissed(), false);
  await trigger.click();
  await menu
    .getByRole("menuitem", { name: "Getting started", exact: true })
    .waitFor();
  assert.deepEqual(await menuNames(menu), [
    "Settings",
    "Getting started",
    "Sign out",
  ]);
  await page.keyboard.press("Escape");
  assert.deepEqual(commands, [
    "getting-started.configure",
    "getting-started.configure",
    "getting-started.configure",
  ]);

  // Once a task starts a turn, Home drops the checklist.
  const d = f.service.domain(),
    profileId = randomUUID(),
    projectId = randomUUID(),
    taskId = randomUUID();
  d.execute({
    type: "profile.create",
    actor: "operator",
    key: randomUUID(),
    profileId,
    name: "Ada",
    instructions: "Lead",
    capabilities: "coordination",
  });
  d.execute({
    type: "project.create",
    actor: "operator",
    key: randomUUID(),
    projectId,
    name: "fixture-app",
    leadProfileId: profileId,
  });
  d.execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    paused: false,
  });
  d.execute({
    type: "task.create",
    actor: "operator",
    key: randomUUID(),
    projectId,
    taskId,
    title: "First item",
    outcome: "Probe",
    ready: false,
  });
  await f.service.provisionTask(taskId);
  d.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    taskId,
    expectedVersion: 1,
    ready: true,
  });
  const deadline = Date.now() + 5000;
  while (f.runtime.turns < 1 && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.runtime.turns, 1);
  await page.goto(`${web.origin}/inbox?tab=in-progress`);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  await page.getByRole("link", { name: "First item" }).first().waitFor();
  assert.equal(await checklist.count(), 0);

  // A failed native login brings Claude back as Needs attention.
  claudeLogin.unavailable = true;
  await page.reload();
  const claude = checklist.getByRole("listitem", {
    name: "Claude (optional)",
    exact: true,
  });
  await claude.getByText("Needs attention", { exact: true }).waitFor();
  assert.equal(await checklist.getByRole("listitem").count(), 1);
  assert.equal(
    await claude.getByRole("link", { name: "Add Claude" }).getAttribute("href"),
    "/settings/runtime#add-claude",
  );
  await f.service.stopTask(taskId);
});

/** Codex and claude are not on every test host's PATH; the rows read the checks as given. */
async function routeReadiness(
  page: Page,
  codexLogin: { pass: boolean },
  claudeLogin = { unavailable: false },
) {
  await page.route("**/api/operator/readiness", async (route) => {
    const response = await route.fetch(),
      body = await response.json();
    for (const check of body.data.checks)
      if (check.id === "codex-executable")
        Object.assign(check, { status: "pass", reason: null, fix: null });
      else if (check.id === "codex-login")
        Object.assign(
          check,
          codexLogin.pass
            ? { status: "pass", reason: null, fix: null }
            : {
                status: "fail",
                reason: "Codex isn't signed in.",
                fix: "Sign in.",
              },
        );
      else if (check.id === "claude-executable")
        Object.assign(check, {
          status: claudeLogin.unavailable ? "pass" : "not-configured",
          reason: claudeLogin.unavailable ? null : "Disabled in Settings",
          fix: claudeLogin.unavailable
            ? null
            : "Enable Claude in Settings → Runtime",
        });
      else if (check.id === "claude-token")
        Object.assign(check, {
          status: claudeLogin.unavailable ? "fail" : "not-configured",
          reason: claudeLogin.unavailable
            ? "Claude native subscription login is unavailable"
            : "Disabled in Settings",
          fix: claudeLogin.unavailable
            ? "Sign in to Claude Code as the service user"
            : "Enable Claude in Settings → Runtime",
        });
    await route.fulfill({ response, json: readinessSchema.parse(body) });
  });
}
/** The page content below the heading: only the getting-started card on a first-run Home. */
async function assertOnlyCard(page: Page) {
  const card = page.getByRole("region", { name: "Get cab running" });
  await card.waitFor();
  // The Inbox is the page; its Needs you panel holds the card and nothing else.
  assert.deepEqual(
    await page.evaluate(() =>
      [...(document.querySelector("main.page")?.children ?? [])]
        .filter((el) => !el.matches("header, .page-header"))
        .map((el) => el.getAttribute("aria-label")),
    ),
    ["Inbox"],
  );
  assert.deepEqual(
    await page.evaluate(() =>
      [...(document.querySelector("#inbox-tab-panel")?.children ?? [])].map(
        (el) => el.getAttribute("aria-label"),
      ),
    ),
    ["Get cab running"],
  );
  assert.equal(
    await page
      .getByRole("tab", { name: /^Needs you/ })
      .getAttribute("aria-selected"),
    "true",
  );
  for (const region of ["Action Inbox", "Project items"])
    assert.equal(await page.getByRole("region", { name: region }).count(), 0);
  assert.equal(
    await page.getByRole("button", { name: "Refresh items" }).count(),
    0,
  );
  assert.equal(await page.getByText("Nothing needs you.").count(), 0);
  return card;
}
const row = (card: import("playwright").Locator, name: string) =>
  card.getByRole("listitem", { name, exact: true });

for (const viewport of viewports)
  test(`Home first run shows only the getting-started card at ${viewport.width}`, async (_t, journey) => {
    const { web, page } = await launch(journey, viewport);
    await routeReadiness(page, { pass: true });
    await page.goto(`${web.origin}/`);
    await submitPassword(page, web.password);
    const card = await assertOnlyCard(page);
    await card.getByText("1 of 3 required steps done").waitFor();
    assert.equal(
      await row(card, "Project")
        .getByRole("link", { name: "Create project" })
        .getAttribute("href"),
      "/settings/projects/new",
    );
    const first = row(card, "First item").getByRole("button", {
      name: "Create item",
    });
    assert.equal(await first.getAttribute("aria-disabled"), "true");
    assert.equal(
      await first.getAttribute("disabled"),
      null,
      "not natively disabled",
    );
    assert.equal(
      await first.evaluate(
        (el) =>
          document.getElementById(el.getAttribute("aria-describedby") ?? "")
            ?.textContent,
      ),
      "Needs a project first.",
    );
    // Tab from the control before it reaches this one, in document order.
    await row(card, "Project")
      .getByRole("link", { name: "Create project" })
      .focus();
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Tab");
      if (await first.evaluate((el) => el === document.activeElement)) break;
    }
    assert.equal(
      await first.evaluate((el) => el === document.activeElement),
      true,
      "the unavailable action is reachable by keyboard",
    );
    // Playwright treats aria-disabled as not actionable; force the click a pointer user makes.
    await first.click({ force: true });
    assert.equal(new URL(page.url()).pathname, "/inbox");
    // The action sits below its explanation on a phone and nothing scrolls sideways.
    const boxes = await page.evaluate(() => {
      const li = document.querySelector<HTMLElement>(
        '[aria-label="First item"]',
      );
      const rect = (selector: string) =>
        li?.querySelector(selector)?.getBoundingClientRect();
      return {
        text: rect(".getting-started-text")?.bottom ?? 0,
        action: rect(".getting-started-action")?.top ?? 0,
        scroll: document.documentElement.scrollWidth,
      };
    });
    assert.ok(boxes.scroll <= viewport.width, "no horizontal scroll");
    if (viewport.width === 390)
      assert.ok(boxes.action >= boxes.text, "the action sits below the detail");
    await captureBrowserEvidence(page, `${viewport.width}-home-first-run`);
  });

test("Home keeps the card until a task starts a turn, then shows the request queue", async (_t, journey) => {
  const { f, web, page } = await launch(journey, viewports[0]);
  await routeReadiness(page, { pass: true });
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await assertOnlyCard(page);

  const leadId = addProfile(f),
    firstProject = addProject(f, "fixture-app", leadId);
  await page.reload();
  let card = await assertOnlyCard(page);
  await row(card, "Project").getByText("Done", { exact: true }).waitFor();
  assert.equal(
    await row(card, "First item")
      .getByRole("link", { name: "Create item" })
      .getAttribute("href"),
    `/tasks/new?project=${firstProject}`,
  );
  // A second project without a lead does not undo Done, and still no board.
  addProject(f, "second-app", null);
  await page.reload();
  card = await assertOnlyCard(page);
  await row(card, "Project").getByText("Done", { exact: true }).waitFor();
  // A task that never starts a turn keeps the card.
  const taskId = addTask(f, firstProject, "Never started");
  await page.reload();
  await assertOnlyCard(page);

  // A turn starts elsewhere; entering the Inbox again swaps the card for the request queue
  // without a reload.
  await startFirstTurn(f, firstProject, taskId);
  await reenterHome(page);
  await page.getByRole("region", { name: "Action Inbox" }).waitFor();
  assert.equal(
    await page.getByRole("region", { name: "Get cab running" }).count(),
    0,
  );

  // Another session and a reload both get the queue.
  const other = await (page.context().browser() as Browser).newPage({
    viewport: viewports[0],
  });
  journey.observe(other);
  other.setDefaultTimeout(5000);
  await routeReadiness(other, { pass: true });
  await other.goto(`${web.origin}/`);
  await submitPassword(other, web.password);
  await other.getByRole("region", { name: "Action Inbox" }).waitFor();
  assert.equal(
    await other.getByRole("region", { name: "Get cab running" }).count(),
    0,
  );
  await page.reload();
  await page.getByRole("region", { name: "Action Inbox" }).waitFor();
  await f.service.stopTask(taskId);
});

for (const viewport of viewports)
  test(`Home first run offers the GitHub CLI login in project setup, not on Home or getting started, at ${viewport.width}`, async (_t, journey) => {
    const { web, page } = await launch(journey, viewport);
    await routeReadiness(page, { pass: true });
    await page.route("**/api/operator/discovery", async (route) => {
      const response = await route.fetch(),
        body = await response.json();
      Object.assign(body.data, {
        configured: false,
        available: false,
        source: null,
        gh: { state: "signed-in", login: "fixture-user" },
        sourceGh: { state: "signed-in", login: "fixture-user" },
      });
      await route.fulfill({ response, json: body });
    });
    await page.goto(`${web.origin}/`);
    await submitPassword(page, web.password);
    const card = await assertOnlyCard(page);
    const github = row(card, "GitHub");
    await github.getByText(/@fixture-user/).waitFor();
    assert.equal(
      await page.getByRole("button", { name: /Use GitHub CLI login/ }).count(),
      0,
    );
    assert.equal(
      await github
        .getByRole("link", { name: "Set discovery credential" })
        .getAttribute("href"),
      "/settings/github-discovery",
    );
    await page.goto(`${web.origin}/getting-started`);
    await page
      .getByRole("region", { name: "Get cab running" })
      .getByText(/@fixture-user/)
      .waitFor();
    assert.equal(
      await page.getByRole("button", { name: /Use GitHub CLI login/ }).count(),
      0,
    );
    await page.goto(`${web.origin}/`);
    const homeCard = await assertOnlyCard(page);
    // Home's own login read has landed, so only setup's reads count below.
    await row(homeCard, "GitHub")
      .getByText(/@fixture-user/)
      .waitFor();
    const project = row(homeCard, "Project");
    await settleGhRead(page, async () => {
      await project.getByRole("link", { name: "Create project" }).click();
      await page.waitForURL("**/settings/projects/new");
    });
    // Step 3 starts collapsed and already offers the login once, without Add a repository.
    await page
      .getByRole("button", { name: "Use GitHub CLI login (@fixture-user)" })
      .waitFor();
    assert.equal(
      await page.getByRole("button", { name: /Use GitHub CLI login/ }).count(),
      1,
    );
    await page.getByRole("button", { name: "Add a repository" }).click();
    assert.equal(
      await page.getByRole("button", { name: /Use GitHub CLI login/ }).count(),
      1,
    );
  });

test("Home first run when the checklist reads fail", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[0]);
  // The workspace read decides what Home shows: without it, neither the card nor the board.
  await page.route("**/api/operator/workspace", (route) => route.abort());
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByText("Projects are unavailable. Try again.").waitFor();
  assert.equal(
    await page.getByRole("region", { name: "Get cab running" }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("region", { name: "Across your projects" }).count(),
    0,
  );
  await page.unroute("**/api/operator/workspace");
  await page.getByRole("button", { name: "Try again" }).click();
  await assertOnlyCard(page);

  // A failed readiness read stays inside the card and still counts three steps.
  await page.route("**/api/operator/readiness", (route) =>
    route.fulfill({ status: 503, json: { error: { code: "unavailable" } } }),
  );
  await page.route("**/api/operator/discovery", (route) => route.abort());
  await page.reload();
  const card = await assertOnlyCard(page);
  await row(card, "Runtime")
    .getByText("Couldn't check", { exact: true })
    .waitFor();
  await card.getByText(/of 3 required steps done/).waitFor();
  assert.equal(
    await row(card, "GitHub")
      .getByRole("link", { name: "Set discovery credential" })
      .count(),
    1,
  );
  assert.equal(
    await page.getByRole("button", { name: /Use GitHub CLI login/ }).count(),
    0,
  );
});

test("Home first run follows readiness and project changes", async (_t, journey) => {
  const { f, web, page } = await launch(journey, viewports[0]);
  const codex = { pass: false };
  await routeReadiness(page, codex);
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  let card = await assertOnlyCard(page);
  await row(card, "Runtime").getByText("Next", { exact: true }).waitFor();
  assert.equal(
    await row(card, "Project")
      .getByRole("link", { name: "Create project" })
      .count(),
    1,
  );
  assert.equal(
    await row(card, "Project").getByText("Next", { exact: true }).count(),
    0,
    "Project is not the primary step while Runtime is",
  );
  const away = async () => {
    await reenterHome(page);
    card = await assertOnlyCard(page);
  };
  codex.pass = true;
  addProject(f, "fixture-app", addProfile(f));
  await away();
  await row(card, "Runtime").getByText("Done", { exact: true }).waitFor();
  await row(card, "Project").getByText("Done", { exact: true }).waitFor();
  await row(card, "First item").getByText("Next", { exact: true }).waitFor();
  codex.pass = false;
  await away();
  await row(card, "Runtime")
    .getByText("Needs attention", { exact: true })
    .waitFor();
});

const themeState = (page: Page) =>
  page.evaluate(() => ({
    dark: document.documentElement.classList.contains("dark"),
    colorScheme: getComputedStyle(document.documentElement).colorScheme,
    ground: getComputedStyle(document.body).backgroundColor,
    stored: localStorage.getItem("cab.theme.v1"),
    inlineScripts: document.querySelectorAll("script:not([src])").length,
  }));

test("System theme follows the OS before the first render and live, with no inline script", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[0], "dark");
  await page.addInitScript(() => {
    new MutationObserver((_records, observer) => {
      const root = document.getElementById("root");
      if (!root?.firstChild) return;
      (window as unknown as { themeAtFirstRender: string }).themeAtFirstRender =
        document.documentElement.className;
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  assert.deepEqual(await themeState(page), {
    dark: true,
    colorScheme: "dark",
    ground: "rgb(10, 10, 11)",
    stored: null,
    inlineScripts: 0,
  });
  assert.equal(
    await page.evaluate(
      () =>
        (window as unknown as { themeAtFirstRender: string })
          .themeAtFirstRender,
    ),
    "dark",
  );
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(
    () => !document.documentElement.classList.contains("dark"),
  );
  const light = await themeState(page);
  assert.equal(light.colorScheme, "light");
  assert.equal(light.ground, "rgb(255, 255, 255)");
});

test("account menu Theme: keyboard choice overrides the OS, persists and System removes it", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[0], "dark");
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  const trigger = page.getByRole("button", {
    name: "Operator account",
    exact: true,
  });
  const menu = page.getByRole("menu");
  const radio = (name: string) =>
    menu.getByRole("menuitemradio", { name, exact: true });
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  const light = radio("Light");
  for (
    let i = 0;
    i < 8 && !(await light.evaluate((el) => el === document.activeElement));
    i++
  )
    await page.keyboard.press("ArrowDown");
  const focus = await light.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      active: el === document.activeElement,
      style: style.outlineStyle,
      width: Number.parseFloat(style.outlineWidth),
    };
  });
  assert.equal(focus.active, true);
  assert.equal(focus.style, "solid");
  assert.ok(focus.width >= 2);
  await page.keyboard.press("Enter");
  assert.equal(await light.getAttribute("aria-checked"), "true");
  assert.equal(await radio("System").getAttribute("aria-checked"), "false");
  assert.equal(await radio("Dark").getAttribute("aria-checked"), "false");
  assert.deepEqual(await themeState(page), {
    dark: false,
    colorScheme: "light",
    ground: "rgb(255, 255, 255)",
    stored: "light",
    inlineScripts: 0,
  });

  await page.reload();
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  assert.equal((await themeState(page)).dark, false);
  await trigger.click();
  assert.equal(await radio("Light").getAttribute("aria-checked"), "true");

  await radio("System").click();
  await page.waitForFunction(() =>
    document.documentElement.classList.contains("dark"),
  );
  assert.equal((await themeState(page)).stored, null);

  await page.emulateMedia({ colorScheme: "light" });
  await radio("Dark").click();
  const forced = await themeState(page);
  assert.equal(forced.dark, true);
  assert.equal(forced.colorScheme, "dark");
  assert.equal(forced.stored, "dark");
  // The Theme choices are not plain menu items.
  assert.equal(await menu.getByRole("menuitem").count(), 3);
});

test("phone drawer Theme group sets, stores and keeps the choice", async (_t, journey) => {
  const { web, page } = await launch(journey, viewports[1], "light");
  await page.goto(`${web.origin}/`);
  await submitPassword(page, web.password);
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  const open = async () => {
    await page.getByRole("button", { name: "Projects and navigation" }).click();
    return page.getByRole("dialog").getByRole("group", { name: "Theme" });
  };
  const group = await open();
  const buttons = group.getByRole("button");
  assert.equal(await buttons.count(), 3);
  for (const height of await buttons.evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().height),
  ))
    assert.ok(height >= 44);
  await group.getByRole("button", { name: "Dark", exact: true }).click();
  assert.equal(
    await group
      .getByRole("button", { name: "Dark", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  const chosen = await themeState(page);
  assert.equal(chosen.dark, true);
  assert.equal(chosen.stored, "dark");
  await page.reload();
  await page.getByRole("heading", { name: "Inbox", exact: true }).waitFor();
  assert.equal((await themeState(page)).dark, true);
});
