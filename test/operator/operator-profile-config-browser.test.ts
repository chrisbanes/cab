import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { browserSuite } from "../fixtures/browser-diagnostics.js";
import type { Page } from "playwright";
import {
  captureSettingsEvidence as captureBrowserEvidence,
  noPageOverflow,
  outcomeMessages,
  phone,
  savedOutcome,
  startSettings,
  trail,
  unpairedBadges,
} from "../fixtures/operator-settings.js";
import { commandRequest } from "../fixtures/setup-browser.js";
import {
  connectorReviewLevelLine,
  connectorSteeringLimit,
} from "../../src/operator/policy-disclosure.js";
import {
  ClaudeShapedFixtureRuntime,
  CodexShapedFixtureRuntime,
  OperatorFixtureRuntime,
} from "../fixtures/operator-web.js";

const test = browserSuite("operator-profile-config-browser");
/** Whether `text` is anywhere the operator can read: page text or a field's value. */
const showsText = (page: Page, text: string) =>
  page.evaluate(
    (needle) =>
      document.body.innerText.includes(needle) ||
      [...document.querySelectorAll("textarea, input")].some((e) =>
        (e as HTMLTextAreaElement).value.includes(needle),
      ),
    text,
  );

test("Create agent saves with one message, a breadcrumb, boundary aside and Cancel", async (_t, journey) => {
  const { f, page } = await startSettings(journey, "/settings/profiles/new");
  await page.getByRole("heading", { level: 1, name: "Create agent" }).waitFor();
  assert.equal(await trail(page), "Settings / Agents / Create agent");
  await page.getByRole("complementary", { name: "Agent boundary" }).waitFor();
  assert.equal(
    await page
      .getByRole("link", { name: "Cancel", exact: true })
      .getAttribute("href"),
    "/settings/agents",
  );
  await page.getByLabel("Agent name", { exact: true }).fill("Tester");
  await page.getByLabel("Summary", { exact: true }).fill("Testing");
  await page
    .getByLabel("Instructions", { exact: true })
    .fill("PRIVATE TESTER INSTRUCTIONS");
  await page.getByLabel("Capabilities", { exact: true }).fill("Runs tests");
  await captureBrowserEvidence(page, "1366-profile-create");
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  await savedOutcome(page);
  const created = f.service
    .domain()
    .profiles()
    .find((r) => r.name === "Tester");
  assert.equal(Number(created?.version), 1);
});

test("Reviewer profile edits in place, restores and revokes, and edits revealed instructions", async (_t, journey) => {
  const { f, ids, page, web } = await startSettings(
    journey,
    "/profiles/:reviewer/settings",
  );
  const reviewer = ids.profiles.Reviewer as string;
  const d = f.service.domain();
  await page
    .getByRole("heading", {
      level: 1,
      name: "Reviewer · agent configuration",
    })
    .waitFor();
  await page.locator(".settings-status").getByText("Revoked").waitFor();
  assert.deepEqual(await unpairedBadges(page.locator(".settings-status")), []);
  assert.equal(
    await page.getByLabel("Summary", { exact: true }).inputValue(),
    "Review",
  );
  assert.equal(
    await page.getByLabel("Capabilities", { exact: true }).inputValue(),
    "Reviewer capabilities",
  );
  await page
    .getByRole("complementary", { name: "Effect of revocation" })
    .waitFor();
  const read = await page.request.get(
    `${web.origin}/api/operator/profiles/${reviewer}/configuration`,
  );
  assert.equal((await read.text()).includes("PRIVATE"), false);
  assert.equal((await page.content()).includes("PRIVATE"), false);
  assert.equal(await showsText(page, "PRIVATE"), false);
  const instructions = page.getByRole("group", {
    name: "Instructions",
    exact: true,
  });
  assert.match(await instructions.innerText(), /Kept\s*·\s*Reveal/);
  assert.equal(
    await page.getByRole("textbox", { name: "Instructions" }).count(),
    0,
  );
  const save = page.getByRole("button", { name: "Save agent", exact: true });
  assert.equal(await save.isDisabled(), true);
  await page
    .getByLabel("Capabilities", { exact: true })
    .fill("Reviews diffs and screenshots");
  const changes = page.getByRole("region", { name: "Changes to save" });
  await changes.getByText("Capabilities edited").waitFor();
  assert.equal(await save.isEnabled(), true);
  await page.getByRole("button", { name: "Restore agent" }).click();
  await changes.getByText("Restore Reviewer").waitFor();
  await captureBrowserEvidence(page, "1366-profile-revoked");
  await save.click();
  await page.locator(".settings-status").getByText("Available").waitFor();
  assert.deepEqual(await unpairedBadges(page.locator(".settings-status")), []);
  assert.equal(d.profile(reviewer).revoked, 0);
  assert.equal(
    d.profile(reviewer).capabilities,
    "Reviews diffs and screenshots",
  );
  await page.getByRole("button", { name: "Revoke agent" }).waitFor();
  await savedOutcome(page);
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some(
      (b) => b.textContent === "Save agent" && b.disabled,
    ),
  );
  await page.getByRole("button", { name: "Revoke agent" }).click();
  await save.click();
  await page.locator(".settings-status").getByText("Revoked").waitFor();
  assert.equal(d.profile(reviewer).revoked, 1);
  await page.getByRole("button", { name: "Reveal instructions" }).click();
  const field = page.getByRole("textbox", {
    name: "Instructions",
    exact: true,
  });
  await field.waitFor();
  assert.equal(await field.inputValue(), "PRIVATE REVIEWER INSTRUCTIONS");
  assert.equal(await field.evaluate((e) => e === document.activeElement), true);
  assert.equal(await save.isDisabled(), true, "revealing is not a change");
  const version = Number(d.profile(reviewer).version);
  await field.fill("PRIVATE NEW REVIEWER INSTRUCTIONS");
  await page
    .getByRole("region", { name: "Changes to save" })
    .getByText("Instructions edited", { exact: true })
    .waitFor();
  assert.equal(
    (
      await page.getByRole("region", { name: "Changes to save" }).innerText()
    ).includes("PRIVATE"),
    false,
  );
  const posted = commandRequest(page);
  await save.click();
  const body = (await posted).postDataJSON() as Record<string, unknown>;
  assert.equal(body.instructions, "PRIVATE NEW REVIEWER INSTRUCTIONS");
  assert.equal(body.expectedVersion, version);
  await page.getByRole("button", { name: "Reveal instructions" }).waitFor();
  assert.equal(await field.count(), 0);
  assert.equal(
    d.profile(reviewer).instructions,
    "PRIVATE NEW REVIEWER INSTRUCTIONS",
  );
  assert.equal(
    d.profile(reviewer).capabilities,
    "Reviews diffs and screenshots",
  );
  assert.equal((await page.content()).includes("PRIVATE"), false);
  assert.equal(await showsText(page, "PRIVATE"), false);
});

test("a profile form whose edits were reverted is clean and picks up a later read", async (_t, journey) => {
  const { f, ids, page } = await startSettings(
    journey,
    "/profiles/:reviewer/settings",
  );
  const reviewer = ids.profiles.Reviewer as string;
  const summary = page.getByLabel("Summary", { exact: true });
  const capabilities = page.getByLabel("Capabilities", { exact: true });
  const changes = page.getByRole("region", { name: "Changes to save" });
  await summary.waitFor();
  await page.getByRole("button", { name: "Reveal instructions" }).click();
  const field = page.getByRole("textbox", {
    name: "Instructions",
    exact: true,
  });
  await field.fill("CHANGED");
  await field.fill("PRIVATE REVIEWER INSTRUCTIONS");
  await summary.fill("Typed");
  await summary.fill("Review");
  await changes.getByText("No changes yet.", { exact: false }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Discard changes" }).count(),
    0,
  );
  f.service.domain().execute({
    type: "profile.configure",
    actor: "operator",
    key: randomUUID(),
    profileId: reviewer,
    expectedVersion: Number(f.service.domain().profile(reviewer).version),
    capabilities: "Changed elsewhere",
  });
  const read = page.waitForResponse(
    (r) => r.request().method() === "GET" && /configuration$/.test(r.url()),
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await read;
  await page.waitForFunction(
    () =>
      (
        document.querySelector(
          'textarea[aria-label="Capabilities"]',
        ) as HTMLTextAreaElement | null
      )?.value === "Changed elsewhere",
  );
  assert.equal(await capabilities.inputValue(), "Changed elsewhere");
});

test("profile instructions reverted or edited keep their state after leaving the page", async (_t, journey) => {
  const { f, ids, page } = await startSettings(
    journey,
    "/profiles/:reviewer/settings",
  );
  const reviewer = ids.profiles.Reviewer as string;
  const save = page.getByRole("button", { name: "Save agent", exact: true });
  const changes = page.getByRole("region", { name: "Changes to save" });
  const field = page.getByRole("textbox", {
    name: "Instructions",
    exact: true,
  });
  const reveal = page.getByRole("button", { name: "Reveal instructions" });
  const leaveAndReturn = async () => {
    await page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Agents", exact: true })
      .click();
    await page
      .getByRole("link", { name: "Reviewer", exact: false })
      .first()
      .click();
    await page.getByLabel("Summary", { exact: true }).waitFor();
  };
  await reveal.click();
  await field.fill("CHANGED");
  await field.fill("PRIVATE REVIEWER INSTRUCTIONS");
  assert.equal(await changes.getByRole("listitem").count(), 0);
  await leaveAndReturn();
  await reveal.waitFor();
  assert.equal(await save.isDisabled(), true);
  await reveal.click();
  await field.fill("EDITED INSTRUCTIONS");
  await leaveAndReturn();
  assert.equal(await field.inputValue(), "EDITED INSTRUCTIONS");
  await changes.getByText("Instructions edited", { exact: true }).waitFor();
  await field.fill("PRIVATE REVIEWER INSTRUCTIONS");
  assert.equal(await changes.getByRole("listitem").count(), 0);
  assert.equal(await save.isDisabled(), true);
  assert.equal(
    f.service.domain().profile(reviewer).instructions,
    "PRIVATE REVIEWER INSTRUCTIONS",
  );
});

test("a profile conflict keeps typed input until the newer version is reviewed", async (_t, journey) => {
  const { f, ids, page } = await startSettings(
    journey,
    "/profiles/:reviewer/settings",
  );
  const reviewer = ids.profiles.Reviewer as string;
  await page.getByLabel("Summary", { exact: true }).waitFor();
  await page.getByLabel("Summary", { exact: true }).fill("Typed summary");
  await page.getByRole("button", { name: "Reveal instructions" }).click();
  const instructions = page.getByRole("textbox", {
    name: "Instructions",
    exact: true,
  });
  await instructions.fill("TYPED INSTRUCTIONS");
  f.service.domain().execute({
    type: "profile.configure",
    actor: "operator",
    key: randomUUID(),
    profileId: reviewer,
    expectedVersion: Number(f.service.domain().profile(reviewer).version),
    capabilities: "Changed elsewhere",
  });
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  await page.getByText("A newer version was saved elsewhere.").waitFor();
  // One warning holds the only way forward, and the typed input is kept.
  const warning = outcomeMessages(page);
  assert.equal(await warning.count(), 1);
  assert.equal(await warning.getAttribute("role"), "alert");
  assert.equal(await warning.getByRole("button").count(), 1);
  assert.equal(
    await page.getByRole("button", { name: "Review changes" }).count(),
    1,
  );
  assert.equal(
    await page.getByLabel("Summary", { exact: true }).inputValue(),
    "Typed summary",
  );
  assert.equal(await instructions.inputValue(), "TYPED INSTRUCTIONS");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Current revision 3.").waitFor();
  await warning.getByRole("button", { name: "Review changes" }).click();
  assert.equal(
    await page.getByLabel("Summary", { exact: true }).inputValue(),
    "Typed summary",
  );
  // The edit after Reveal is kept and rides on the newer version.
  assert.equal(await instructions.inputValue(), "TYPED INSTRUCTIONS");
  const sent = commandRequest(page);
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  const body = (await sent).postDataJSON() as Record<string, unknown>;
  assert.equal(body.expectedVersion, 3);
  assert.equal(body.instructions, "TYPED INSTRUCTIONS");
  await savedOutcome(page);
  assert.equal(f.service.domain().profile(reviewer).summary, "Typed summary");
  assert.equal(
    f.service.domain().profile(reviewer).instructions,
    "TYPED INSTRUCTIONS",
  );
});

test("project settings highlight the project in the sidebar; phone profile pages use Back", async (_t, journey) => {
  const { ids, page, web } = await startSettings(
    journey,
    "/projects/:atlas/settings",
  );
  await page
    .getByRole("heading", { level: 1, name: "Atlas · project configuration" })
    .waitFor();
  assert.equal(
    await page
      .locator("aside.sidebar")
      .getByRole("link", { name: "Atlas" })
      .getAttribute("aria-current"),
    "true",
  );
  await page.setViewportSize(phone);
  await page.goto(`${web.origin}/profiles/${ids.profiles.Mira}/settings`);
  await page
    .getByRole("heading", { level: 1, name: "Mira · agent configuration" })
    .waitFor();
  await page.getByRole("link", { name: "Back to Agents" }).waitFor();
  assert.equal(
    await page.getByRole("navigation", { name: "Breadcrumb" }).isVisible(),
    false,
  );
  await captureBrowserEvidence(page, "390-profile");
});

const controlHeights = (page: Page, labels: string[]) =>
  Promise.all(
    labels.map(
      async (label) =>
        (await page.getByLabel(label, { exact: true }).boundingBox())?.height ??
        0,
    ),
  );

test("Create agent chooses Claude with model and effort, rejecting invalid values before sending", async (_t, journey) => {
  const { f, page } = await startSettings(journey, "/settings/profiles/new");
  let sent = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/operator/commands")) sent++;
  });
  await page.getByLabel("Agent name", { exact: true }).fill("Claude tester");
  await page.getByLabel("Instructions", { exact: true }).fill("Test");
  await page.getByLabel("Capabilities", { exact: true }).fill("Tests");
  assert.equal(
    await page.getByLabel("Runtime", { exact: true }).inputValue(),
    "codex",
  );
  // Codex takes a model and effort too; blank leaves the runtime default.
  assert.equal(await page.getByLabel("Model", { exact: true }).count(), 1);
  await page.getByLabel("Runtime", { exact: true }).selectOption("claude");
  await page
    .getByText("The Claude runtime is not enabled on this service.", {
      exact: false,
    })
    .waitFor();
  await page.getByLabel("Model", { exact: true }).fill("a b");
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  await page.getByText("Model cannot contain spaces.").waitFor();
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Model",
  );
  assert.equal(sent, 0);
  await page.getByLabel("Model", { exact: true }).fill("sonnet");
  await page.getByLabel("Reasoning effort", { exact: true }).fill("high");
  const request = commandRequest(page);
  await page.getByRole("button", { name: "Create agent", exact: true }).click();
  assert.deepEqual((await request).postDataJSON().runtime, {
    harness: "claude",
    model: "sonnet",
    reasoningEffort: "high",
  });
  await savedOutcome(page);
  const created = f.service
    .domain()
    .profiles()
    .find((r) => r.name === "Claude tester");
  assert.deepEqual(f.service.domain().profileRuntime(String(created?.id)), {
    harness: "claude",
    model: "sonnet",
    reasoningEffort: "high",
  });
  await page.setViewportSize(phone);
  await page
    .getByRole("button", { name: "Create another agent", exact: true })
    .click();
  await page.getByLabel("Runtime", { exact: true }).selectOption("claude");
  for (const height of await controlHeights(page, [
    "Runtime",
    "Model",
    "Reasoning effort",
  ]))
    assert.ok(height >= 44, `control height ${height}`);
  await noPageOverflow(page);
  await captureBrowserEvidence(page, "390-profile-create-runtime");
});

test("Agent configuration switches Codex to Claude and back as new revisions", async (_t, journey) => {
  const { f, ids, page, web } = await startSettings(
    journey,
    "/settings/agents",
  );
  const builder = ids.profiles.Builder as string;
  const d = f.service.domain();
  await page.getByText("Runtime: Codex").first().waitFor();
  await page.goto(`${web.origin}/profiles/${builder}/settings`);
  await page
    .getByRole("complementary", { name: "Runtime change" })
    .getByText("affects new conversations only", { exact: false })
    .waitFor();
  await page.getByLabel("Runtime", { exact: true }).selectOption("claude");
  await page.getByLabel("Model", { exact: true }).fill("sonnet");
  await page.getByLabel("Reasoning effort", { exact: true }).fill("high");
  const changes = page.getByRole("region", { name: "Changes to save" });
  await changes.getByText("Runtime: Codex → Claude · sonnet · high").waitFor();
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  await page.getByText("Current revision 2.").waitFor();
  await savedOutcome(page);
  assert.deepEqual(d.profileRuntime(builder), {
    harness: "claude",
    model: "sonnet",
    reasoningEffort: "high",
  });
  await captureBrowserEvidence(page, "1366-profile-runtime-claude");
  await page.getByLabel("Runtime", { exact: true }).selectOption("codex");
  await changes.getByText("Runtime: Claude · sonnet · high → Codex").waitFor();
  const request = commandRequest(page);
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  assert.deepEqual((await request).postDataJSON().runtime, {
    harness: "codex",
  });
  await page.getByText("Current revision 3.").waitFor();
  assert.deepEqual(d.profileRuntime(builder), { harness: "codex" });
  assert.deepEqual(d.profileRuntime(builder, 2), {
    harness: "claude",
    model: "sonnet",
    reasoningEffort: "high",
  });
  await page.goto(`${web.origin}/settings/agents`);
  await page
    .locator(".settings-row", { hasText: "Builder" })
    .getByText("Runtime: Codex")
    .waitFor();
});

async function claudeDefaultProfile(
  journey: Parameters<typeof startSettings>[0],
  path = "/settings/profiles/new",
) {
  const fixture = await startSettings(journey, path, undefined, undefined, {
    runtimeFactory: (_context, harness) =>
      harness === "claude"
        ? new ClaudeShapedFixtureRuntime()
        : new OperatorFixtureRuntime(),
    serviceOptions: { runtimeHarnesses: ["codex", "claude"] },
  });
  const { f } = fixture;
  await f.service.configureRuntime({
    key: randomUUID(),
    harness: "codex",
    enabled: false,
    confirmedBoundTasks: f.service
      .runtimeSettings()
      .find((r) => r.harness === "codex")?.boundTasks,
  });
  return fixture;
}

const waitForProfileRuntime = (page: Page, expected: string) =>
  page.waitForFunction(
    (value) =>
      document.querySelector<HTMLSelectElement>('select[aria-label="Runtime"]')
        ?.value === value,
    expected,
  );

test("New agent starts on the first enabled runtime: Claude when Codex is disabled", async (_t, journey) => {
  const { page } = await claudeDefaultProfile(journey);
  await page.reload();
  const runtime = page.getByLabel("Runtime", { exact: true });
  await runtime.waitFor();
  // Visibility precedes the workspace read and the effect that applies its default.
  await waitForProfileRuntime(page, "claude");
  assert.equal(await runtime.inputValue(), "claude");
});

for (const schedule of [
  "late-clean",
  "late-dirty",
  "late-choice",
  "workspace-first",
] as const)
  test(`New agent runtime follows workspace without replacing edits: ${schedule}`, async (_t, journey) => {
    const { page } = await claudeDefaultProfile(
      journey,
      schedule === "workspace-first" ? "/settings/agents" : undefined,
    );
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let held!: () => void;
    const reading = new Promise<void>((done) => {
      held = done;
    });
    journey.cleanup(async () => release(), "release-workspace-read");
    const chronology: Array<Record<string, unknown>> = [];
    await page.route("**/api/operator/workspace", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      chronology.push({
        event: "workspace-held",
        observedAt: body.observedAt,
        harnesses: body.data.harnesses.map(
          (h: { harness: string; enabled: boolean }) => ({
            harness: h.harness,
            enabled: h.enabled,
          }),
        ),
      });
      held();
      await gate;
      await route.fulfill({ response });
    });
    try {
      await page.reload();
      await reading;
      if (schedule === "workspace-first") {
        release();
        await page.getByText("Connected", { exact: true }).waitFor();
        await page
          .getByRole("link", { name: "Create agent", exact: true })
          .click();
      }
      const runtime = page.getByLabel("Runtime", { exact: true });
      await runtime.waitFor();
      // These fields only render once draft initialization has selected a harness.
      await page.getByLabel("Model", { exact: true }).waitFor();
      const node = await runtime.elementHandle();
      assert.ok(node);
      chronology.push({
        event: "initialized",
        value: await runtime.inputValue(),
        modelRendered: true,
      });
      assert.equal(
        await runtime.inputValue(),
        schedule === "workspace-first" ? "claude" : "codex",
      );
      if (schedule === "late-dirty")
        await page.getByLabel("Agent name", { exact: true }).fill("Kept name");
      if (schedule === "late-choice") {
        await runtime.selectOption("claude");
        await page.getByLabel("Model", { exact: true }).fill("sonnet");
      }
      chronology.push({
        event: "before-release",
        value: await runtime.inputValue(),
        focused: await runtime.evaluate((el) => el === document.activeElement),
      });
      release();
      await page.getByText("Connected", { exact: true }).waitFor();
      const expected = schedule === "late-dirty" ? "codex" : "claude";
      await waitForProfileRuntime(page, expected);
      // The selected-runtime note/settings establish application of the real payload too.
      if (schedule === "late-dirty")
        await page
          .getByText("The Codex runtime is not enabled on this service.", {
            exact: false,
          })
          .waitFor();
      else
        await page
          .getByRole("complementary", { name: "Execution policy" })
          .getByRole("list", { name: "Disclosed limits" })
          .waitFor();
      chronology.push({
        event: "workspace-applied",
        value: await runtime.inputValue(),
        sameNode: await node.evaluate((el) => el.isConnected),
      });
      assert.equal(await runtime.inputValue(), expected);
      assert.equal(await node.evaluate((el) => el.isConnected), true);
      if (schedule === "late-dirty")
        assert.equal(
          await page.getByLabel("Agent name", { exact: true }).inputValue(),
          "Kept name",
        );
      if (schedule === "late-choice")
        assert.equal(
          await page.getByLabel("Model", { exact: true }).inputValue(),
          "sonnet",
        );
    } finally {
      release();
      _t.diagnostic(JSON.stringify({ schedule, chronology }));
      await page.unrouteAll({ behavior: "wait" });
    }
  });

const codexSettingsOptions = {
  runtimeFactory: (
    _context: unknown,
    harness: string,
  ): OperatorFixtureRuntime =>
    harness === "codex"
      ? new CodexShapedFixtureRuntime()
      : new OperatorFixtureRuntime(),
};

test("Codex agent configuration sets, shows and clears model and effort", async (_t, journey) => {
  const { f, ids, page, web } = await startSettings(
    journey,
    "/settings",
    undefined,
    undefined,
    codexSettingsOptions,
  );
  const builder = ids.profiles.Builder as string;
  const d = f.service.domain();
  await page.goto(`${web.origin}/profiles/${builder}/settings`);
  await page
    .getByText("Leave model or effort blank to use the Codex default.")
    .waitFor();
  const model = page.getByLabel("Model", { exact: true });
  const effort = page.getByLabel("Reasoning effort", { exact: true });
  assert.deepEqual(await model.locator("option").allTextContents(), [
    "Default",
    "m-default",
    "m-alt",
  ]);
  // The efforts follow the chosen model.
  assert.deepEqual(await effort.locator("option").allTextContents(), [
    "Default",
    "low",
    "high",
  ]);
  await model.selectOption("m-alt");
  assert.deepEqual(await effort.locator("option").allTextContents(), [
    "Default",
    "medium",
  ]);
  await effort.selectOption("medium");
  const changes = page.getByRole("region", { name: "Changes to save" });
  await changes.getByText("Runtime: Codex → Codex · m-alt · medium").waitFor();
  const saved = commandRequest(page);
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  assert.deepEqual((await saved).postDataJSON().runtime, {
    harness: "codex",
    model: "m-alt",
    reasoningEffort: "medium",
  });
  await page.getByText("Current revision 2.").waitFor();
  assert.deepEqual(d.profileRuntime(builder), {
    harness: "codex",
    model: "m-alt",
    reasoningEffort: "medium",
  });
  await page.goto(`${web.origin}/settings/agents`);
  await page
    .locator(".settings-row", { hasText: "Builder" })
    .getByText("Runtime: Codex · m-alt · medium")
    .waitFor();

  await page.goto(`${web.origin}/profiles/${builder}/settings`);
  await model.selectOption("");
  await effort.selectOption("");
  await changes.getByText("Runtime: Codex · m-alt · medium → Codex").waitFor();
  const cleared = commandRequest(page);
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  assert.deepEqual((await cleared).postDataJSON().runtime, {
    harness: "codex",
  });
  await page.getByText("Current revision 3.").waitFor();
  assert.deepEqual(d.profileRuntime(builder), { harness: "codex" });
  // The earlier revision keeps its settings.
  assert.deepEqual(d.profileRuntime(builder, 2), {
    harness: "codex",
    model: "m-alt",
    reasoningEffort: "medium",
  });
});

test("Codex agent configuration rejects a stored effort the runtime no longer lists", async (_t, journey) => {
  const { f, ids, page, web } = await startSettings(
    journey,
    "/settings",
    undefined,
    undefined,
    codexSettingsOptions,
  );
  const builder = ids.profiles.Builder as string;
  const d = f.service.domain();
  d.execute({
    type: "profile.configure",
    actor: "operator",
    key: randomUUID(),
    profileId: builder,
    expectedVersion: Number(d.profile(builder).version),
    runtime: { harness: "codex", model: null, reasoningEffort: "gone" },
  } as never);
  let sent = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/operator/commands")) sent++;
  });
  await page.goto(`${web.origin}/profiles/${builder}/settings`);
  await page
    .getByLabel("Reasoning effort", { exact: true })
    .locator("option", { hasText: "gone (not supported)" })
    .waitFor({ state: "attached" });
  await page.getByLabel("Model", { exact: true }).selectOption("m-alt");
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  await page.getByText("Reasoning effort must be one of: medium.").waitFor();
  assert.equal(sent, 0);
});

test("Agent configuration uses native extensions and cannot submit retired skill settings", async (_t, journey) => {
  const { page } = await startSettings(journey, "/profiles/:reviewer/settings");
  await page
    .getByText(
      "Authentication, instructions, skills, plugins, MCP servers and hooks come from the service user's native harness setup.",
      { exact: false },
    )
    .waitFor();
  assert.equal(
    await page.getByLabel("Installed plugin", { exact: true }).count(),
    0,
  );
  assert.equal(
    await page
      .getByRole("button", { name: "Global skills", exact: true })
      .count(),
    0,
  );
  await page.getByLabel("Summary", { exact: true }).fill("Native setup");
  const sent = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/operator/commands"),
  );
  await page.getByRole("button", { name: "Save agent", exact: true }).click();
  const payload = (await sent).postDataJSON();
  assert.equal("skills" in payload, false);
  const nativeSetup = page.getByRole("complementary", {
    name: "Native harness setup",
  });
  await nativeSetup.waitFor();
  assert.match(await nativeSetup.innerText(), /may act outside cab's tools/);
  assert.equal((await page.innerText("body")).includes("never run"), false);
  await savedOutcome(page);
});

test("Agent configuration edits Claude connector tools and Codex servers separately, refusing a tool that sends or deletes before sending", async (_t, journey) => {
  const { f, ids, page } = await startSettings(
    journey,
    "/profiles/:reviewer/settings",
  );
  const reviewer = ids.profiles.Reviewer as string;
  const d = f.service.domain();
  const version = Number(d.profile(reviewer).version);
  const field = page.getByLabel("Claude connector tools", { exact: true });
  const servers = page.getByLabel("Codex servers", { exact: true });
  assert.equal(await field.inputValue(), "");
  assert.equal(await servers.inputValue(), "");
  // Each field says which harness's turns it applies to.
  await page.getByText(/^For Claude turns only:/).waitFor();
  await page.getByText(/^For Codex turns only:/).waitFor();
  // The fields say who decides a listed call at each level, and that a message can steer the agent.
  await page
    .getByText(connectorReviewLevelLine, { exact: false })
    .first()
    .waitFor();
  await page
    .getByText(connectorSteeringLimit, { exact: false })
    .first()
    .waitFor();
  let sent = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/operator/commands")) sent++;
  });
  const save = page.getByRole("button", { name: "Save agent", exact: true });
  await field.fill(
    "mcp__claude_ai_Gmail__search_threads\nmcp__claude_ai_Gmail__send_message",
  );
  await save.click();
  await page
    .getByText(
      "No agent can be given a connector tool that sends or deletes: mcp__claude_ai_Gmail__send_message.",
    )
    .waitFor();
  assert.equal(sent, 0);
  await field.fill(
    "mcp__claude_ai_Gmail__search_threads\nmcp__claude_ai_Gmail__create_draft",
  );
  await servers.fill("arr");
  const changes = page.getByRole("region", { name: "Changes to save" });
  await changes
    .getByText(
      "Claude connector tools: none → mcp__claude_ai_Gmail__search_threads, mcp__claude_ai_Gmail__create_draft",
    )
    .waitFor();
  await changes.getByText("Codex servers: none → arr").waitFor();
  await save.click();
  await savedOutcome(page);
  assert.deepEqual(d.profileConnectorTools(reviewer), [
    "mcp__claude_ai_Gmail__search_threads",
    "mcp__claude_ai_Gmail__create_draft",
    "codex:arr",
  ]);
  // No revision: running assignments keep their agent revision and stay current.
  assert.equal(Number(d.profile(reviewer).version), version);
  await page.reload();
  assert.equal(
    await page
      .getByLabel("Claude connector tools", { exact: true })
      .inputValue(),
    "mcp__claude_ai_Gmail__search_threads\nmcp__claude_ai_Gmail__create_draft",
  );
  assert.equal(
    await page.getByLabel("Codex servers", { exact: true }).inputValue(),
    "arr",
  );
});
