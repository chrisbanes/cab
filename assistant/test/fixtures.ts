import type { QuestionForm } from "../server/questions.js";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { type Browser, chromium, type Page } from "playwright";
import { PasswordAuth } from "../server/auth.js";
import { AssistantHttp } from "../server/http.js";
import type {
  StructuredQuestionAnswers,
  StructuredQuestionSet,
} from "../server/questions.js";
import type {
  Runtime,
  TurnHooks,
  TurnInput,
  TurnOutcome,
} from "../server/runtime.js";
import { type Config, AssistantService } from "../server/service.js";

/** Polls `check` until it holds, failing after `timeoutMs`. */
export async function until(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail("Condition not met in time");
    await delay(10);
  }
}

interface FakeTurn {
  input: TurnInput;
  hooks: TurnHooks;
  sessionId: string;
  turnId: string;
  settle: (outcome: TurnOutcome) => void;
}

/** A runtime whose turns the test drives: it says things, asks questions and ends turns. */
export class FakeRuntime implements Runtime {
  readonly prompts: string[] = [];
  private readonly started: FakeTurn[] = [];

  get turns(): number {
    return this.started.length;
  }

  runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutcome> {
    return new Promise((settle) => {
      const turn = {
        input,
        hooks,
        sessionId: input.sessionId ?? randomUUID(),
        turnId: `fixture-turn-${this.started.length + 1}`,
        settle,
      };
      this.started.push(turn);
      this.prompts.push(input.prompt);
      hooks.started({ sessionId: turn.sessionId, turnId: turn.turnId });
    });
  }

  async stop(): Promise<void> {
    for (const turn of this.started) turn.settle("failed");
  }

  /** The 1-based `turn`, once started. */
  turn(turn: number): FakeTurn {
    const started = this.started[turn - 1];
    assert.ok(started, `turn ${turn} started`);
    return started;
  }

  /** Sends the turn's agent items in order, then completes the turn; a string is a message. */
  reply(turn: number, ...items: (string | { omitted: string })[]): void {
    const { hooks } = this.turn(turn);
    for (const item of items)
      hooks.item(
        typeof item === "object"
          ? { itemId: randomUUID(), kind: "omitted", reason: item.omitted }
          : { itemId: randomUUID(), kind: "completed", text: item },
      );
    this.complete(turn);
  }

  complete(turn: number, outcome: TurnOutcome = "completed"): void {
    this.turn(turn).settle(outcome);
  }

  /** The agent calls `cab_ask_question` during the turn. */
  ask(turn: number, args: unknown) {
    return this.turn(turn).hooks.ask(args);
  }

  /** The runtime asks a native question during the turn; resolves with the delivered answer. */
  native(
    turn: number,
    questions: StructuredQuestionSet,
  ): Promise<StructuredQuestionAnswers | Error> {
    return this.turn(turn)
      .hooks.native({ itemId: randomUUID(), questions })
      .catch((error: Error) => error);
  }
}

const webDir = fileURLToPath(new URL("../public", import.meta.url));

/** A service in a fresh data directory, with a password and the fake runtime as its agent. */
export async function createFixture(
  t: Pick<TestContext, "after">,
  config: Config = { agent: { runtime: "claude" } },
) {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  const password = randomBytes(12).toString("base64url");
  await PasswordAuth.initialize(join(dataDir, "auth.json"), password);
  let current = config;
  const writeConfig = (next: Config) => {
    current = next;
    return writeFile(join(dataDir, "config.json"), JSON.stringify(next));
  };
  await writeConfig(config);
  const runtime = new FakeRuntime();
  const open = () => AssistantService.open({ dataDir, runtime: () => runtime });
  const webs: AssistantHttp[] = [];
  const fixture = {
    dataDir,
    password,
    runtime,
    service: await open(),
    /** The data directory's database, as the service has it open. */
    get db() {
      return fixture.service.db;
    },
    /** Makes `values` private: secrets passed to the agent, redacted from every read. */
    secret: (...values: string[]) =>
      writeConfig({
        ...current,
        secrets: Object.fromEntries(values.map((v, i) => [`SECRET_${i}`, v])),
      }),
    configure: writeConfig,
    async startWeb() {
      const http = await AssistantHttp.start(fixture.service, {
        port: 0,
        webDir,
      });
      webs.push(http);
      return {
        origin: http.origin,
        password,
        close: () => http.close(),
      };
    },
    /** Stops the service and opens it again on the same data directory, as a restart does. */
    async reopen() {
      await Promise.allSettled(webs.splice(0).map((web) => web.close()));
      await fixture.service.close();
      fixture.service = await open();
    },
    async close() {
      await Promise.allSettled(webs.splice(0).map((web) => web.close()));
      await fixture.service.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  t.after(() => fixture.close());
  return fixture;
}
export type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** The runs of a task, oldest first. */
export function runsOf(fixture: Fixture, taskId: string): string[] {
  return (
    fixture.db
      .prepare("SELECT id FROM runs WHERE taskId = ? ORDER BY createdAt, rowid")
      .all(taskId) as { id: string }[]
  ).map((row) => row.id);
}

/** Waits until every run of the task has finished. */
export async function untilTaskWorkSettles(fixture: Fixture, taskId: string) {
  await until(
    () =>
      !fixture.db
        .prepare(
          "SELECT 1 FROM runs WHERE taskId = ? AND state IN ('queued','running')",
        )
        .get(taskId) && runsOf(fixture, taskId).length > 0,
  );
}

/** A signed-in browser session for HTTP calls: cookie, Origin and CSRF token. */
export async function sessionClient(web: { origin: string; password: string }) {
  let response = await fetch(`${web.origin}/api/session`);
  let cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  let csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  response = await fetch(`${web.origin}/api/login`, {
    method: "POST",
    headers: {
      cookie,
      origin: web.origin,
      "x-csrf-token": csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ password: web.password }),
  });
  assert.equal(response.status, 200);
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  csrf = ((await response.json()) as { csrfToken: string }).csrfToken;
  return {
    cookie,
    csrf,
    get: (path: string) =>
      fetch(`${web.origin}${path}`, { headers: { cookie } }),
    post: (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${web.origin}${path}`, {
        method: "POST",
        headers: {
          cookie,
          origin: web.origin,
          "x-csrf-token": csrf,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
  };
}

/** Signs a page in at `path` and waits for the signed-in page's heading. */
export async function signIn(
  page: Page,
  web: { origin: string; password: string },
  path: string,
) {
  await page.goto(web.origin + path);
  await page.getByLabel("Password").fill(web.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator("main.page h1").waitFor();
}

/**
 * A test that drives Chromium. The service profile (`CAB_TEST_PROFILE=service`), which runs
 * without browser executables, skips it.
 */
export function browserTest(
  name: string,
  run: (t: TestContext, browser: Browser) => Promise<void>,
) {
  return test(name, {
    skip:
      process.env.CAB_TEST_PROFILE === "service"
        ? "browser test; service profile"
        : false,
    timeout: 60_000,
  }, async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    await run(t, browser);
  });
}

/** A signed-in Chromium page on a fixture with the web app served. */
export async function signedInPage(
  t: TestContext,
  browser: Browser,
  path = "/today",
) {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
  });
  page.setDefaultTimeout(5000);
  await signIn(page, web, path);
  return { f, web, page };
}

export const choiceForm: QuestionForm = {
  version: 1,
  questions: [
    {
      id: "choice",
      kind: "single-choice",
      label: "Choose the guide's audience",
      required: true,
      customAllowed: false,
      options: [
        {
          id: "members",
          label: "Every new member",
          description: "Separate owner setup.",
        },
        {
          id: "owners",
          label: "Team owners",
          description: "Keep the setup guide.",
        },
      ],
      recommended: ["members"],
    },
  ],
};
