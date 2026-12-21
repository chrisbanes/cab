import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import {
  browserTest as test,
  type Fixture,
  signedInPage,
  until,
} from "./fixtures.js";

async function start(f: Fixture, text: string) {
  return (
    await f.service.assistant.start(
      { commandId: randomUUID(), text },
      f.service.access(),
    )
  ).response.thread.id;
}

const unavailable = {
  status: 503,
  contentType: "application/json",
  body: JSON.stringify({
    error: { code: "unavailable", message: "Service unavailable." },
  }),
};

test("a thread added as context lasts for this request by default, and Remove takes it away for good, both shown from their answers when every reread fails", async (t, browser) => {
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
  // Every reread of the thread fails: the addition and the removal still show, from their own
  // answers, and the failed reread says so with a way to try again. Later the rereads wait at a
  // gate instead, so no background read can settle and clear the alert before Try again is clicked.
  const threadPath = `**/api/assistant/v1/threads/${trip}`;
  let mode: "fail" | "hold" | "pass" = "fail";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(threadPath, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (mode === "fail") return route.fulfill(unavailable);
    if (mode === "hold") await gate;
    // The page aborts a held read when Try again supersedes it, and the route is gone by then.
    await route.fallback().catch(() => {});
  });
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
  const failed = page.getByRole("alert");
  await failed.getByText("Refresh failed.", { exact: false }).waitFor();
  assert.equal(
    await page.getByRole("list", { name: "Linked threads" }).count(),
    0,
  );
  mode = "hold";
  await failed.getByRole("button", { name: "Try again" }).click();
  await failed.waitFor({ state: "detached" });
  // The thread shows no status while a retry is pending, so the retried read's 200 proves it landed.
  const retried = page.waitForResponse(
    (r) =>
      r.request().method() === "GET" &&
      r.url().endsWith(`/threads/${trip}`) &&
      r.status() === 200,
  );
  mode = "pass";
  release();
  await retried;
  await page.unroute(threadPath);
  assert.equal(
    await page.getByRole("list", { name: "Linked threads" }).count(),
    0,
  );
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

/** A signed-in page and two threads, the budget and the trip, each with its turn started. */
async function linkedTrip(
  t: Parameters<Parameters<typeof test>[1]>[0],
  browser: Parameters<Parameters<typeof test>[1]>[1],
) {
  const { f, web, page } = await signedInPage(t, browser);
  const budget = await start(f, "Household budget");
  const trip = await start(f, "Plan the holiday");
  await until(() => f.runtime.turns === 2);
  return { f, web, page, budget, trip };
}

const link = (f: Fixture, from: string, to: string, lifetime: string) =>
  f.service.assistant.link(
    from,
    { commandId: randomUUID(), threadId: to, lifetime },
    f.service.access(),
    () => {},
  );

/**
 * Holds the response to a POST to `url` once the service has answered it, until `release`;
 * `captured` resolves when it is held. A revoke by default.
 */
async function hold(page: Page, url = "**/context-links/*/revoke") {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held!: () => void;
  const captured = new Promise<void>((resolve) => {
    held = resolve;
  });
  await page.route(url, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const response = await route.fetch();
    held();
    await gate;
    await route.fulfill({ response });
  });
  return { captured, release };
}

const threadRead = (trip: string) => `**/api/assistant/v1/threads/${trip}`;

test("a removal answered late changes only the context, and keeps a draft typed meanwhile", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  await link(f, trip, budget, "request");
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Household budget" }).waitFor();

  const revoke = await hold(page);
  await linked
    .getByRole("button", { name: "Remove Household budget, This request only" })
    .click();
  await revoke.captured;
  // The trip's turn, by its prompt: the two threads' turns start in no fixed order.
  const turn =
    f.runtime.prompts.findIndex((p) => p.endsWith("\n\nPlan the holiday")) + 1;
  assert.equal(
    f.runtime.ask(turn, { question: "Which train should I take?" }).success,
    true,
  );
  const answer = page.getByLabel("Answer");
  await answer.fill("The 9:15");

  // Rereads wait while the late response applies.
  let reads!: () => void;
  const readGate = new Promise<void>((resolve) => {
    reads = resolve;
  });
  await page.route(threadRead(trip), async (route) => {
    if (route.request().method() === "GET") await readGate;
    await route.fallback();
  });
  revoke.release();
  await linked.waitFor({ state: "detached" });
  await until(
    async () => await context.getByLabel("Keep for this thread").isEnabled(),
  );
  assert.equal(await answer.inputValue(), "The 9:15");
  // The confirmed removal leaves focus where the operator went meanwhile.
  assert.equal(
    await answer.evaluate((field) => field === document.activeElement),
    true,
  );
  // Another client keeps the budget for the thread; only a read can show it.
  await link(f, trip, budget, "thread");
  reads();
  await linked.getByText("Kept for this thread").waitFor();
  assert.equal(await answer.inputValue(), "The 9:15");
  assert.equal(await linked.getByRole("listitem").count(), 1);
});

test("a removal answered late leaves a link added meanwhile elsewhere, even when the reread fails", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  const renovation = await start(f, "Kitchen renovation");
  await link(f, trip, renovation, "request");
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Kitchen renovation" }).waitFor();
  await context.getByLabel("Add a thread").selectOption("Household budget");

  const revoke = await hold(page);
  await linked
    .getByRole("button", {
      name: "Remove Kitchen renovation, This request only",
    })
    .click();
  await revoke.captured;
  // Another client links the budget thread; a poll shows it.
  await link(f, trip, budget, "request");
  await linked.getByRole("link", { name: "Household budget" }).waitFor();
  // Every reread from here fails.
  await page.route(threadRead(trip), (route) =>
    route.request().method() === "GET"
      ? route.fulfill(unavailable)
      : route.fallback(),
  );
  revoke.release();
  await page
    .getByRole("alert")
    .getByText("Refresh failed.", { exact: false })
    .waitFor();
  await linked.getByRole("link", { name: "Kitchen renovation" }).waitFor({
    state: "detached",
  });
  assert.equal(
    await linked.getByRole("link", { name: "Household budget" }).count(),
    1,
  );
  await until(
    async () => await context.getByLabel("Keep for this thread").isEnabled(),
  );
  assert.equal(await context.getByLabel("Add a thread").inputValue(), "");
  assert.equal(
    await context.getByRole("button", { name: "Add" }).isDisabled(),
    true,
  );
});

test("a thread linked elsewhere while picked is no longer selected, so Add sends nothing", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await context.getByLabel("Keep for this thread").check();
  await link(f, trip, budget, "request");
  await context
    .getByRole("list", { name: "Linked threads" })
    .getByText("This request only")
    .waitFor();
  assert.equal(await context.getByLabel("Add a thread").inputValue(), "");
  assert.equal(
    await context.getByRole("button", { name: "Add" }).isDisabled(),
    true,
  );
  assert.equal(
    f.db.prepare("SELECT 1 FROM context_links WHERE lifetime = 'thread'").get(),
    undefined,
  );
});

test("an addition answered late, after another client removed and added it again, shows one link even when the reread fails", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await context.getByLabel("Add a thread").selectOption("Household budget");

  const add = await hold(
    page,
    `**/api/assistant/v1/threads/${trip}/context-links`,
  );
  await context.getByRole("button", { name: "Add" }).click();
  await add.captured;
  // A poll shows the link the held answer confirms.
  await linked.getByRole("link", { name: "Household budget" }).waitFor();
  const first = (
    f.db.prepare("SELECT id FROM context_links").get() as { id: string }
  ).id;
  // Another client removes it and adds it again; a poll shows the new link.
  await f.service.assistant.unlink(
    trip,
    first,
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  const again = (await link(f, trip, budget, "request")).response.thread.context
    .links[0]!.id;
  await page.waitForResponse(
    async (response) =>
      response.request().method() === "GET" &&
      response.url().endsWith(`/api/assistant/v1/threads/${trip}`) &&
      response.ok() &&
      (
        (await response.json()) as {
          thread: { context: { links: { id: string }[] } };
        }
      ).thread.context.links[0]?.id === again,
  );
  await page.route(threadRead(trip), (route) =>
    route.request().method() === "GET"
      ? route.fulfill(unavailable)
      : route.fallback(),
  );
  add.release();
  await until(
    async () => await context.getByLabel("Keep for this thread").isEnabled(),
  );
  await page
    .getByRole("alert")
    .getByText("Refresh failed.", { exact: false })
    .waitFor();
  assert.equal(await linked.getByRole("listitem").count(), 1);
  assert.equal(
    await linked.getByRole("button", { name: /^Remove / }).count(),
    1,
  );
  // Removing the one row revokes the re-added link, and leaves the stale one as it was.
  const revokedAt = (id: string) =>
    (
      f.db
        .prepare("SELECT revokedAt FROM context_links WHERE id = ?")
        .get(id) as { revokedAt: number | null }
    ).revokedAt;
  const staleRevokedAt = revokedAt(first);
  assert.notEqual(staleRevokedAt, null);
  assert.equal(revokedAt(again), null);
  await linked.getByRole("button", { name: /^Remove / }).click();
  await linked.waitFor({ state: "detached" });
  assert.notEqual(revokedAt(again), null);
  assert.equal(revokedAt(first), staleRevokedAt);
});

test("a settled thread still shows another client's removal without a reload", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  const { response } = await link(f, trip, budget, "thread");
  const turn =
    f.runtime.prompts.findIndex((p) => p.endsWith("\n\nPlan the holiday")) + 1;
  f.runtime.reply(turn, "Planned.");
  await page.goto(`${web.origin}/threads/${trip}`);
  await page.getByRole("region", { name: "Tasks" }).getByText("Done").waitFor();
  const context = page.getByRole("region", { name: "Context" });
  const linked = context.getByRole("list", { name: "Linked threads" });
  await linked.getByRole("link", { name: "Household budget" }).waitFor();

  await f.service.assistant.unlink(
    trip,
    response.thread.context.links[0]!.id,
    { commandId: randomUUID() },
    f.service.access(),
    () => {},
  );
  await linked.waitFor({ state: "detached" });
  await context.getByText("The agent uses only this thread.").waitFor();
});

test("Retry keeps the explanation of an unconfirmed change while it is sent again", async (t, browser) => {
  const { f, web, page, trip } = await linkedTrip(t, browser);
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const linksPath = `**/api/assistant/v1/threads/${trip}/context-links`;
  // The service records the link, but its answer never arrives.
  await page.route(linksPath, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  await context.getByRole("button", { name: "Add" }).click();
  const unknown = context.getByText("We couldn't confirm this change.", {
    exact: false,
  });
  await unknown.waitFor();
  await page.unroute(linksPath);

  const retried = await hold(page, linksPath);
  const retry = context.getByRole("button", { name: "Retry" });
  await retry.click();
  await retried.captured;
  await until(async () => await retry.isDisabled());
  assert.equal(await unknown.isVisible(), true);
  retried.release();
  await unknown.waitFor({ state: "detached" });
  await context
    .getByRole("list", { name: "Linked threads" })
    .getByRole("link", { name: "Household budget" })
    .waitFor();
  assert.equal(
    Number(
      (
        f.db.prepare("SELECT count(*) AS n FROM context_links").get() as {
          n: number;
        }
      ).n,
    ),
    1,
  );
});

test("threads to add that can't be read say so, and Try again reads them", async (t, browser) => {
  const { web, page, trip } = await linkedTrip(t, browser);
  const inboxPath = "**/api/assistant/v1/inbox";
  await page.route(inboxPath, (route) => route.fulfill(unavailable));
  await page.goto(`${web.origin}/threads/${trip}`);
  const context = page.getByRole("region", { name: "Context" });
  const failed = context.getByRole("alert");
  await failed.getByText("Threads to add are unavailable.").waitFor();
  assert.equal(
    await context
      .getByLabel("Add a thread")
      .getByRole("option", { name: "Household budget" })
      .count(),
    0,
  );
  await page.unroute(inboxPath);
  await failed.getByRole("button", { name: "Try again" }).click();
  await failed.waitFor({ state: "detached" });
  await context.getByLabel("Add a thread").selectOption("Household budget");
});

test("after a confirmed Remove, focus moves to the next row's Remove, else the previous row's, else the picker", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  const renovation = await start(f, "Kitchen renovation");
  const garden = await start(f, "Garden plans");
  for (const target of [budget, renovation, garden])
    await link(f, trip, target, "thread");
  await page.goto(`${web.origin}/threads/${trip}`);
  const linked = page
    .getByRole("region", { name: "Context" })
    .getByRole("list", { name: "Linked threads" });
  const remove = (title: string) =>
    linked.getByRole("button", {
      name: `Remove ${title}, Kept for this thread`,
    });
  const focused = () =>
    page.evaluate(
      () =>
        document.activeElement?.getAttribute("aria-label") ??
        document.activeElement?.id ??
        "",
    );
  // A removal whose answer is lost: a poll drops its row before Retry confirms it, and focus
  // still moves to the next row's Remove.
  const revokes = "**/context-links/*/revoke";
  await page.route(revokes, async (route) => {
    await route.fetch();
    await route.abort();
  });
  await remove("Kitchen renovation").click();
  await linked.getByRole("link", { name: "Kitchen renovation" }).waitFor({
    state: "detached",
  });
  await page.unroute(revokes);
  await page
    .getByRole("region", { name: "Context" })
    .getByRole("button", { name: "Retry" })
    .click();
  await until(
    async () =>
      (await focused()) === "Remove Garden plans, Kept for this thread",
  );
  await remove("Garden plans").click();
  await until(
    async () =>
      (await focused()) === "Remove Household budget, Kept for this thread",
  );
  await remove("Household budget").click();
  await until(async () => (await focused()) === "context-thread");
});

test("a Remove answered late leaves focus on another row's link the operator went to meanwhile", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  const renovation = await start(f, "Kitchen renovation");
  for (const target of [budget, renovation])
    await link(f, trip, target, "thread");
  await page.goto(`${web.origin}/threads/${trip}`);
  const linked = page
    .getByRole("region", { name: "Context" })
    .getByRole("list", { name: "Linked threads" });
  const revoke = await hold(page);
  await linked
    .getByRole("button", {
      name: "Remove Household budget, Kept for this thread",
    })
    .click();
  await revoke.captured;
  const other = linked.getByRole("link", { name: "Kitchen renovation" });
  await other.focus();
  revoke.release();
  await linked
    .getByRole("link", { name: "Household budget" })
    .waitFor({ state: "detached" });
  await until(
    async () =>
      await linked
        .getByRole("button", { name: /^Remove / })
        .first()
        .isEnabled(),
  );
  assert.equal(await other.evaluate((a) => a === document.activeElement), true);
});

test("a Remove answered late, with focus lost to the page meanwhile, still moves focus to the next row's Remove", async (t, browser) => {
  const { f, web, page, budget, trip } = await linkedTrip(t, browser);
  const renovation = await start(f, "Kitchen renovation");
  for (const target of [budget, renovation])
    await link(f, trip, target, "thread");
  await page.goto(`${web.origin}/threads/${trip}`);
  const linked = page
    .getByRole("region", { name: "Context" })
    .getByRole("list", { name: "Linked threads" });
  const revoke = await hold(page);
  await linked
    .getByRole("button", {
      name: "Remove Household budget, Kept for this thread",
    })
    .click();
  await revoke.captured;
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  revoke.release();
  await until(
    async () =>
      (await page.evaluate(() =>
        document.activeElement?.getAttribute("aria-label"),
      )) === "Remove Kitchen renovation, Kept for this thread",
  );
});

test("with no request open, a pick can only be added by keeping it for the thread", async (t, browser) => {
  const { f, web, page, trip } = await linkedTrip(t, browser);
  const turn =
    f.runtime.prompts.findIndex((p) => p.endsWith("\n\nPlan the holiday")) + 1;
  f.runtime.reply(turn, "Planned.");
  // Every task of the thread is closed, so no request is open.
  f.db.prepare("UPDATE tasks SET state = 'done' WHERE threadId = ?").run(trip);
  await page.goto(`${web.origin}/threads/${trip}`);
  await page.getByRole("region", { name: "Tasks" }).getByText("Done").waitFor();
  const context = page.getByRole("region", { name: "Context" });
  await context.getByLabel("Add a thread").selectOption("Household budget");
  const add = context.getByRole("button", { name: "Add" });
  await context
    .getByText("No request is open. Keep it for the thread instead.")
    .waitFor();
  assert.equal(
    await context.getByLabel("Keep for this thread").isChecked(),
    false,
  );
  assert.equal(await add.isDisabled(), true);
  await context.getByLabel("Keep for this thread").check();
  assert.equal(await add.isEnabled(), true);
  assert.equal(f.db.prepare("SELECT 1 FROM context_links").get(), undefined);
});
