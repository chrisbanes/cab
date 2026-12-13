import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { chromium, type Browser } from "playwright";
import { builtInProject } from "../../src/core/project-names.js";
import { AssistantClient } from "../../web/src/assistant-api.js";
import { settleDraft } from "../../web/src/thread-composer-state.js";
import {
  browserSuite,
  type BrowserJourney,
} from "../fixtures/browser-diagnostics.js";
import {
  configureBuiltInAgent,
  ReplyingFixtureRuntime,
} from "../fixtures/assistant.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { signIn } from "../fixtures/operator-settings.js";
import { databaseOf } from "../fixtures/service-internals.js";
import { until } from "../fixtures/until.js";

const test = browserSuite("assistant-thread-composer");

async function launch(journey: BrowserJourney) {
  const f = await journey.start("fixture.create", () =>
    createOperatorFixture(
      undefined,
      undefined,
      journey.fixtureOptions,
      () => new ReplyingFixtureRuntime(),
    ),
  );
  let browser: Browser | undefined;
  journey.cleanup(
    (primary) => f.close(browser, primary),
    "fixture.close",
    () => f.lifecycle.steps,
  );
  configureBuiltInAgent(f.service);
  const web = await journey.start("fixture.web", () => f.startWeb());
  browser = await journey.start("browser.launch", () => chromium.launch());
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  journey.observe(page);
  page.setDefaultTimeout(5000);
  await signIn(page, web, "/inbox");
  return { f, web, page };
}

const builtInTasks = (f: Awaited<ReturnType<typeof launch>>["f"]) =>
  Number(
    (
      databaseOf(f.service)
        .prepare("SELECT count(*) AS n FROM domain_tasks WHERE projectId = ?")
        .get(builtInProject.id) as { n: number }
    ).n,
  );

test("a message from the composer opens its thread, shows the work and then the agent's reply", async (_t, journey) => {
  const { f, page } = await launch(journey);
  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByRole("heading", { name: "New thread" }).waitFor();
  // No project or agent to choose.
  assert.equal(await page.getByRole("combobox").count(), 0);
  await page.getByLabel("Message").fill("Book a table for Friday");
  await page.getByRole("button", { name: "Send" }).click();

  await page
    .getByRole("heading", { name: "Book a table for Friday" })
    .waitFor();
  assert.match(page.url(), /\/threads\/[0-9a-f-]{36}$/);
  const messages = page
    .getByRole("list", { name: "Messages" })
    .getByRole("listitem");
  await until(() => f.runtime.turns === 1);
  await messages.first().getByText("Running").waitFor();

  f.runtime.reply(1, "Booked for 7pm at the corner bistro.");
  await messages
    .nth(1)
    .getByText("Booked for 7pm at the corner bistro.")
    .waitFor();
  assert.deepEqual(
    await messages.evaluateAll((items) =>
      items.map((item) => item.getAttribute("data-author")),
    ),
    ["operator", "agent"],
  );
  await messages.first().getByText("Book a table for Friday").waitFor();
  assert.equal(builtInTasks(f), 1);
});

test("a reply that follows its task closing still appears without a reload", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Sort the receipts");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Sort the receipts" }).waitFor();
  await until(() => f.runtime.turns === 1);
  const messages = page
    .getByRole("list", { name: "Messages" })
    .getByRole("listitem");
  await messages.first().getByText("Running").waitFor();

  // As a lead's completion does mid-turn: the task closes before the turn ends.
  databaseOf(f.service)
    .prepare("UPDATE domain_tasks SET state = 'done' WHERE projectId = ?")
    .run(builtInProject.id);
  await messages.first().getByText("Done").waitFor();
  f.runtime.reply(1, "Sorted by month.");
  await messages.nth(1).getByText("Sorted by month.").waitFor();
});

test("a failed submission keeps the message, survives a reload and retries the same request once", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Renew the passport");

  // The first send is lost after reaching the service: its outcome is unknown.
  let sent: string | undefined;
  await page.route("**/api/assistant/v1/threads", async (route) => {
    sent = route.request().postData() ?? undefined;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("button", { name: "Retry" }).waitFor();
  await page
    .getByText("We couldn't confirm the message was received.")
    .waitFor();
  assert.equal(
    await page.getByLabel("Message").inputValue(),
    "Renew the passport",
  );
  assert.equal(await page.getByLabel("Message").getAttribute("readonly"), "");
  await page.unroute("**/api/assistant/v1/threads");
  assert.equal(builtInTasks(f), 1);

  // A reload keeps the unconfirmed request; Retry replays it under the same command id.
  await page.reload();
  await page.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal(
    await page.getByLabel("Message").inputValue(),
    "Renew the passport",
  );
  const retried = page.waitForRequest("**/api/assistant/v1/threads");
  await page.getByRole("button", { name: "Retry" }).click();
  assert.equal((await retried).postData(), sent);
  await page.getByRole("heading", { name: "Renew the passport" }).waitFor();
  assert.equal(builtInTasks(f), 1);

  // A started thread leaves the composer empty for the next one.
  await page.goto(`${web.origin}/threads/new`);
  assert.equal(await page.getByLabel("Message").inputValue(), "");
});

test("discarding an unconfirmed request makes the message editable as a new one", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Order the paint");
  const bodies: string[] = [];
  await page.route("**/api/assistant/v1/threads", async (route) => {
    bodies.push(route.request().postData() ?? "");
    await route.abort("connectionreset");
  });
  await page.getByRole("button", { name: "Send" }).click();
  await page
    .getByText("it may already have been sent: check the Inbox")
    .waitFor();
  await page.unroute("**/api/assistant/v1/threads");

  await page.getByRole("button", { name: "Discard" }).click();
  await page.getByRole("button", { name: "Send" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Discard" }).count(), 0);
  assert.equal(await page.getByLabel("Message").getAttribute("readonly"), null);
  assert.equal(
    await page.getByLabel("Message").inputValue(),
    "Order the paint",
  );
  await page.getByLabel("Message").fill("Order the blue paint");
  const sent = page.waitForRequest("**/api/assistant/v1/threads");
  await page.getByRole("button", { name: "Send" }).click();
  const second = JSON.parse((await sent).postData() ?? "{}");
  assert.notEqual(second.commandId, JSON.parse(bodies[0] ?? "{}").commandId);
  await page.getByRole("heading", { name: "Order the blue paint" }).waitFor();
  assert.equal(builtInTasks(f), 1);
});

test("a retry refused for sign-in keeps the unconfirmed request, which replays once signed in again", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Cancel the gym membership");
  let sent: string | undefined;
  await page.route("**/api/assistant/v1/threads", async (route) => {
    sent = route.request().postData() ?? undefined;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("button", { name: "Retry" }).waitFor();
  await page.unroute("**/api/assistant/v1/threads");
  assert.equal(builtInTasks(f), 1);

  // The session ends before the retry: a refusal of the replay, not of the first send.
  await page.context().clearCookies();
  await page.getByRole("button", { name: "Retry" }).click();
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();

  await signIn(page, web, "/threads/new");
  await page.getByRole("button", { name: "Retry" }).waitFor();
  const retried = page.waitForRequest("**/api/assistant/v1/threads");
  await page.getByRole("button", { name: "Retry" }).click();
  assert.equal((await retried).postData(), sent);
  await page
    .getByRole("heading", { name: "Cancel the gym membership" })
    .waitFor();
  assert.equal(builtInTasks(f), 1);
});

test("a first send refused for sign-in after the thread was written keeps the request, which replays once signed in again", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Renew the car insurance");
  let sent: string | undefined;
  // The session ends while the service writes the thread, so its answer is sign-in.
  await page.route("**/api/assistant/v1/threads", async (route) => {
    sent = route.request().postData() ?? undefined;
    await route.fetch();
    await page.context().clearCookies();
    await route.fulfill({
      status: 401,
      json: { error: { code: "unauthenticated", message: "Sign in." } },
    });
  });
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  await page.unroute("**/api/assistant/v1/threads");
  assert.equal(builtInTasks(f), 1);

  await signIn(page, web, "/threads/new");
  await page.getByRole("button", { name: "Retry" }).waitFor();
  const retried = page.waitForRequest("**/api/assistant/v1/threads");
  await page.getByRole("button", { name: "Retry" }).click();
  assert.equal((await retried).postData(), sent);
  await page
    .getByRole("heading", { name: "Renew the car insurance" })
    .waitFor();
  assert.equal(builtInTasks(f), 1);
});

test("a message this browser cannot keep is not sent", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Water the plants");
  let posts = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/assistant/v1/threads")) posts++;
  });
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  await page.getByRole("button", { name: "Send" }).click();
  await page
    .getByText("This browser couldn't keep a copy of the message")
    .waitFor();
  assert.equal(posts, 0);
  assert.equal(builtInTasks(f), 0);
});

/** Holds each thread request after the service answers it, until released in turn. */
async function holdAnswers(page: Awaited<ReturnType<typeof launch>>["page"]) {
  const held: (() => void)[] = [];
  await page.route("**/api/assistant/v1/threads", async (route) => {
    const response = await route.fetch();
    await new Promise<void>((resolve) => held.push(resolve));
    await route.fulfill({ response });
  });
  return held;
}

const threadPage = (origin: string) =>
  new RegExp(`^${origin}/threads/[0-9a-f-]{36}$`);

test("an answer that arrives after leaving the composer leaves the request to retry, which opens its thread", async (_t, journey) => {
  const { f, web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Find a plumber");
  const held = await holdAnswers(page);
  await page.getByRole("button", { name: "Send" }).click();
  await until(() => held.length === 1);
  await page.getByRole("link", { name: "Inbox" }).first().click();
  await page.waitForURL(`${web.origin}/inbox`);
  const answered = page.waitForResponse("**/api/assistant/v1/threads");
  held[0]?.();
  await answered;
  await page.waitForTimeout(200);
  assert.equal(page.url(), `${web.origin}/inbox`);
  assert.equal(builtInTasks(f), 1);
  await page.unroute("**/api/assistant/v1/threads");

  await page.getByRole("link", { name: "New thread" }).click();
  await page.getByRole("button", { name: "Retry" }).waitFor();
  assert.equal(await page.getByLabel("Message").inputValue(), "Find a plumber");
  await page.getByRole("button", { name: "Retry" }).click();
  await page.waitForURL(threadPage(web.origin));
  await page.getByRole("heading", { name: "Find a plumber" }).waitFor();
  assert.equal(builtInTasks(f), 1);
});

for (const order of ["the first send", "the retry"] as const)
  test(`a retry overlapping an unanswered send opens one thread when ${order} answers first`, async (_t, journey) => {
    const { f, web, page } = await launch(journey);
    await page.goto(`${web.origin}/threads/new`);
    await page.getByLabel("Message").fill("Fix the gutter");
    const held = await holdAnswers(page);
    await page.getByRole("button", { name: "Send" }).click();
    await until(() => held.length === 1);
    await page.getByRole("link", { name: "Inbox" }).first().click();
    await page.waitForURL(`${web.origin}/inbox`);
    await page.getByRole("link", { name: "New thread" }).click();
    await page.getByRole("button", { name: "Retry" }).click();
    await until(() => held.length === 2);
    const [first, second] =
      order === "the first send" ? [held[0], held[1]] : [held[1], held[0]];
    let answered = page.waitForResponse("**/api/assistant/v1/threads");
    first?.();
    await answered;
    answered = page.waitForResponse("**/api/assistant/v1/threads");
    second?.();
    await answered;
    await page.waitForURL(threadPage(web.origin));
    await page.getByRole("heading", { name: "Fix the gutter" }).waitFor();
    assert.equal(builtInTasks(f), 1);
  });

test("the tab names a thread page without its message, before and after the session ends", async (_t, journey) => {
  const { web, page } = await launch(journey);
  await page.goto(`${web.origin}/threads/new`);
  await page.getByLabel("Message").fill("Call the dentist");
  await page.getByRole("button", { name: "Send" }).click();
  await page.getByRole("heading", { name: "Call the dentist" }).waitFor();
  assert.equal(await page.title(), "Thread · cab");

  // The thread view keeps polling, so its next read meets the ended session.
  await page.context().clearCookies();
  await page.getByRole("heading", { name: "Sign in", exact: true }).waitFor();
  assert.ok(!(await page.title()).includes("dentist"));
});

nodeTest(
  "only a refusal that proves nothing was written releases a sent request",
  () => {
    const sent = { commandId: crypto.randomUUID(), text: "Plan the trip" };
    for (const code of [
      "unauthenticated",
      "forbidden",
      "redaction-limit",
      "command-outcome-unknown",
      "unavailable",
    ])
      assert.deepEqual(settleDraft(sent, { code }).sent, sent, code);
    for (const code of ["invalid-input", "body-too-large", "conflict"])
      assert.deepEqual(
        settleDraft(sent, { code }),
        { version: 1, text: "Plan the trip" },
        code,
      );
    assert.deepEqual(settleDraft(sent, "recorded"), { version: 1, text: "" });
  },
);

nodeTest(
  "a sign-in refusal from before signing in again leaves the new session alone",
  async () => {
    let generation = 0,
      expired = 0;
    let answer!: (response: Response) => void;
    const client = new AssistantClient(
      (() =>
        new Promise<Response>((resolve) => (answer = resolve))) as typeof fetch,
      () => expired++,
      () => {
        const captured = generation;
        return () => captured === generation;
      },
    );
    const read = client.readThread(crypto.randomUUID()).catch(() => null);
    generation++;
    answer(Response.json({}, { status: 401 }));
    await read;
    assert.equal(expired, 0);
    const current = client.readThread(crypto.randomUUID()).catch(() => null);
    answer(Response.json({}, { status: 401 }));
    await current;
    assert.equal(expired, 1);
  },
);
