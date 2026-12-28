import assert from "node:assert/strict";
import {
  createDecipheriv,
  createECDH,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { type Browser, chromium, type Page } from "playwright";
import { PasswordAuth } from "../server/auth.js";
import {
  assistantApiPrefix,
  assistantRepositoryResponseSchema,
  assistantRepositoryTaskResponseSchema,
  assistantRepositoryTasksResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { AssistantHttp } from "../server/http.js";
import { shellWord } from "../server/mcp-setup.js";
import type { PushRequest, PushTransport } from "../server/push.js";
import type {
  QuestionForm,
  StructuredQuestionAnswers,
  StructuredQuestionSet,
} from "../server/questions.js";
import type {
  RunUsage,
  Runtime,
  TurnHooks,
  TurnInput,
  TurnOutcome,
} from "../server/runtime.js";
import {
  type Config,
  AssistantService,
  type ServiceOptions,
} from "../server/service.js";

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

const cleanups = new WeakMap<object, (() => unknown)[]>();

/**
 * Runs `undo` after the test: the last registered first, and each one even when another fails. Plain
 * `after` hooks run in the order registered and stop at the first failure, so a directory that could
 * not be removed left the service open and its test file running forever.
 */
export function cleanup(
  t: Pick<TestContext, "after">,
  undo: () => unknown,
): void {
  const registered = cleanups.get(t);
  if (registered) {
    registered.push(undo);
    return;
  }
  const undos = [undo];
  cleanups.set(t, undos);
  t.after(async () => {
    const failures: unknown[] = [];
    for (const run of undos.reverse())
      try {
        await run();
      } catch (error) {
        failures.push(error);
      }
    if (failures.length) throw new AggregateError(failures, "Cleanup failed");
  });
}

interface FakeTurn {
  /** The turn's input, with the prompt and wiki as the runtime received them. */
  input: Omit<TurnInput, "prompt"> & { prompt: string; wiki?: string };
  hooks: TurnHooks;
  sessionId: string;
  turnId: string;
  settle: (outcome: TurnOutcome) => void;
  /** Whether the operator's stop aborted the turn. */
  interrupted: boolean;
}

/** A runtime whose turns the test drives: it says things, asks questions and ends turns. */
export class FakeRuntime implements Runtime {
  readonly prompts: string[] = [];
  /** The runtime names the service asked for, in order; it asks once per name. */
  readonly selected: string[] = [];
  /** Fails the next turn before it starts, as a runtime that cannot launch does. */
  refuseNext = false;
  /** Fails the next turn after dispatching its prompt, as a lost `turn/start` reply does. */
  loseNext = false;
  /** Awaited by the next turn just before it builds and hands over its prompt. */
  beforeDispatch: (() => Promise<void>) | undefined;
  /**
   * Keeps an interrupted turn open, and its agent's stop unreported, for the test to end, as a
   * slow runtime does. Otherwise a stop ends the agent's work at once.
   */
  holdInterrupts = false;
  private readonly started: FakeTurn[] = [];

  get turns(): number {
    return this.started.length;
  }

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutcome> {
    if (this.refuseNext) {
      this.refuseNext = false;
      throw new Error("Runtime could not start");
    }
    const before = this.beforeDispatch;
    this.beforeDispatch = undefined;
    if (before) await before();
    const { text, wiki } = input.prompt([input.workspace]);
    hooks.dispatched();
    if (this.loseNext) {
      this.loseNext = false;
      throw new Error("turn/start timed out");
    }
    return new Promise((settle) => {
      const turn: FakeTurn = {
        input: { ...input, prompt: text, ...(wiki ? { wiki } : {}) },
        hooks,
        sessionId: input.sessionId ?? randomUUID(),
        turnId: `fixture-turn-${this.started.length + 1}`,
        settle,
        interrupted: false,
      };
      input.signal?.addEventListener("abort", () => {
        turn.interrupted = true;
        if (this.holdInterrupts) return;
        hooks.halted("ended");
        settle("failed");
      });
      this.started.push(turn);
      this.prompts.push(text);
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

  /** The agent calls `cab_create_task` during the turn. */
  createTask(turn: number, args: unknown) {
    return this.turn(turn).hooks.createTask(args);
  }

  /** The agent calls `cab_offer_next_steps` during the turn. */
  offerNextSteps(turn: number, args: unknown) {
    return this.turn(turn).hooks.offerNextSteps(args);
  }

  /** The agent calls `cab_file_finding` during the turn. */
  fileFinding(turn: number, args: unknown) {
    return this.turn(turn).hooks.fileFinding(args);
  }

  /** The agent calls `cab_report_check_failed` during the turn. */
  reportCheckFailed(turn: number, args: unknown) {
    return this.turn(turn).hooks.reportCheckFailed(args);
  }

  /** The agent calls `cab_ask_standing_instruction` during the turn. */
  askStandingInstruction(turn: number, args: unknown) {
    return this.turn(turn).hooks.askStandingInstruction(args);
  }

  /** The agent calls `cab_list_standing_instructions` during the turn. */
  listStandingInstructions(turn: number) {
    return this.turn(turn).hooks.listStandingInstructions({});
  }

  /**
   * The runtime asks a native question during the turn; resolves with the delivered answer, or
   * the error that released the turn without one. Reusing `itemId` retransmits the request.
   */
  native(
    turn: number,
    questions: StructuredQuestionSet,
    itemId: string = randomUUID(),
  ): Promise<StructuredQuestionAnswers | Error> {
    return this.turn(turn)
      .hooks.native({ itemId, questions })
      .catch((error: Error) => error);
  }

  /** The runtime reports what the turn has used so far. */
  usage(turn: number, report: RunUsage): void {
    this.turn(turn).hooks.usage(report);
  }

  /** The runtime reports whether the stopped turn's agent work ended. */
  halted(turn: number, result: "ended" | "unconfirmed"): void {
    this.turn(turn).hooks.halted(result);
  }

  /** The runtime resolves a native request itself. */
  nativeResolved(turn: number, itemId: string): void {
    this.turn(turn).hooks.nativeResolved(itemId);
  }
}

const webDir = fileURLToPath(new URL("../public", import.meta.url));

/** A service in a fresh data directory, with a password and the fake runtime as its agent. */
export async function createFixture(
  t: Pick<TestContext, "after">,
  config: Config = { agent: { runtime: "claude" } },
  /** The service's clock, when a test controls time. */
  now?: () => number,
  /** Where alerts go; by default they are dropped. */
  pushTransport: PushTransport = async () => undefined,
  /** How Settings runs coding agents' CLIs on the host; by default the real ones. */
  clients?: ServiceOptions["clients"],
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
  const open = async (recover = true) => {
    const service = await AssistantService.open({
      dataDir,
      runtime: (name) => {
        runtime.selected.push(name);
        return runtime;
      },
      ...(now ? { now } : {}),
      pushTransport,
      ...(clients ? { clients } : {}),
    });
    if (recover) service.start();
    return service;
  };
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
    /** Serves the web app; `origins` are the `--origin` values, beside the loopback ones. */
    async startWeb(port = 0, origins?: readonly string[]) {
      const http = await AssistantHttp.start(fixture.service, {
        port,
        webDir,
        ...(origins ? { origins } : {}),
      });
      webs.push(http);
      return {
        origin: http.origin,
        origins: http.origins,
        password,
        close: () => http.close(),
      };
    },
    /**
     * Stops the service and opens it again on the same data directory, as a restart does.
     * Without `recover`, the service is open but not yet started, as before `service.start()`.
     */
    async reopen({ recover = true } = {}) {
      await Promise.allSettled(webs.splice(0).map((web) => web.close()));
      await fixture.service.close();
      fixture.service = await open(recover);
    },
    async close() {
      await Promise.allSettled(webs.splice(0).map((web) => web.close()));
      await fixture.service.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  cleanup(t, () => fixture.close());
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
    // Playwright's own handler closes the browser but keeps the process, so the runner couldn't stop it.
    const browser = await chromium.launch({ handleSIGTERM: false });
    t.after(() => browser.close());
    await run(t, browser);
  });
}

/**
 * Fake `gh` and `t3` commands for repository tasks, with the config `sources` that name them. Each
 * answers what the test set for a pull request or a thread, and fails for any other.
 */
export async function fakeRepositoryTools(t: Pick<TestContext, "after">) {
  const dir = await mkdtemp(join(tmpdir(), "cab-fake-tools-"));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "userdata"));
  await writeFile(join(dir, "userdata", "environment-id"), "env-1\n");
  const command = async (name: string, script: string) => {
    const path = join(dir, name);
    await writeFile(path, `#!/bin/sh\n${script}\n`);
    await chmod(path, 0o755);
    return path;
  };
  // gh pr view NUMBER --repo OWNER/REPO …
  const gh = await command("gh", `cat "${dir}/pr-$(basename "$5")-$3"`);
  // t3 thread show … -- ID, t3 thread send … -- ID - (kept for `sent`), or t3 thread list …
  // --project=FOLDER --json, as T3 Code answers a folder no project holds.
  const t3 = await command(
    "t3",
    `if [ "$2" = list ]; then for a; do case "$a" in --project=*) p="\${a#--project=}";; esac; done
f="${dir}/list-$(printf %s "$p" | tr / _)"
[ -e "$f" ] || { echo "No T3 Code project matches '$p'. Pass a project id or a path inside a project." >&2; exit 1; }
cat "$f"; exit; fi
if [ "$2" = send ]; then while [ "$1" != -- ]; do shift; done
message="$(cat | tr '\\n' ' ')"; : > "${dir}/sending"
while [ -e "${dir}/hold" ]; do sleep 0.05; done
printf '%s\\t%s\\n' "$2" "$message" >> "${dir}/sent"; exit; fi
for id; do :; done; cat "${dir}/thread-$id"`,
  );
  return {
    sources: {
      github: { executable: gh },
      t3: { executable: t3, baseDir: dir },
    },
    /** What GitHub says of a pull request in the repository named `repo`, whoever owns it. */
    pullRequest: (
      repo: string,
      number: number,
      state: "OPEN" | "CLOSED" | "MERGED",
    ) =>
      writeFile(
        join(dir, `pr-${repo}-${number}`),
        JSON.stringify({
          state,
          mergedAt: state === "MERGED" ? "2026-12-01T10:00:00Z" : null,
        }),
      ),
    /** What T3 Code says of a thread. */
    thread: (id: string, status: "running" | "completed", updatedAt: number) =>
      writeFile(
        join(dir, `thread-${id}`),
        JSON.stringify({
          thread: {
            threadId: id,
            status,
            activeRunId: status === "running" ? "run-1" : null,
            updatedAt: new Date(updatedAt).toISOString(),
          },
          messages: [],
        }),
      ),
    /** What `t3 thread list` prints for the project holding `folder`: its threads, or other text. */
    threadList: (folder: string, threads: object[] | string) =>
      writeFile(
        join(dir, `list-${folder.replaceAll("/", "_")}`),
        typeof threads === "string" ? threads : JSON.stringify(threads),
      ),
    /** Each message sent to a thread with `t3 thread send`, oldest first. */
    async sent() {
      const log = await readFile(join(dir, "sent"), "utf8").catch(() => "");
      return log
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [thread, message] = line.split("\t");
          return { thread: thread!, message: message!.trim() };
        });
    },
    /** Keeps sends from finishing until `releaseSends`. */
    holdSends: () => writeFile(join(dir, "hold"), ""),
    releaseSends: () => rm(join(dir, "hold")),
    /** A send has begun. */
    sending: () =>
      readFile(join(dir, "sending")).then(
        () => true,
        () => false,
      ),
    /** The pull request or thread can no longer be read. */
    lose: (file: `pr-${string}` | `thread-${string}`) => rm(join(dir, file)),
    /** T3's environment id can no longer be read. */
    loseEnvironment: () => rm(join(dir, "userdata", "environment-id")),
    restoreEnvironment: () =>
      writeFile(join(dir, "userdata", "environment-id"), "env-1\n"),
  };
}

/** A signed-in Chromium page on a fixture with the web app served. */
export async function signedInPage(
  t: TestContext,
  browser: Browser,
  path = "/today",
  config?: Config,
) {
  const f = await createFixture(t, config);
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

/**
 * A scripted Codex App Server for `CodexRuntime`: `script` is module code run after these
 * helpers. `on(method, handler)` handles a request or notification from cab (a reply to a
 * server request is `response:<id>`), `send(message)` writes one, and initialize and
 * thread/start answer by default, as do the background terminal clean and list, with none
 * left. Every line cab sends is kept for `received()`.
 */
export async function fakeCodex(t: Pick<TestContext, "after">, script: string) {
  const dir = await mkdtemp(join(tmpdir(), "cab-fake-codex-"));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "received.jsonl");
  const executable = join(dir, "codex.mjs");
  await writeFile(log, "");
  await writeFile(
    executable,
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const handlers = new Map();
const on = (method, handler) => handlers.set(method, handler);
on("initialize", (m) => send({ id: m.id, result: {} }));
on("thread/start", (m) => send({ id: m.id, result: { thread: { id: "thread-1" } } }));
on("thread/backgroundTerminals/clean", (m) => send({ id: m.id, result: {} }));
on("thread/backgroundTerminals/list", (m) => send({ id: m.id, result: { data: [] } }));
createInterface({ input: process.stdin }).on("line", (line) => {
  appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const message = JSON.parse(line);
  handlers.get(message.method ?? \`response:\${message.id}\`)?.(message);
});
${script}
`,
  );
  await chmod(executable, 0o755);
  return {
    executable,
    // A line still being appended is partial; ignore it until its newline lands.
    received: (): {
      id?: unknown;
      method?: string;
      [key: string]: unknown;
    }[] => {
      const text = readFileSync(log, "utf8");
      return text
        .slice(0, text.lastIndexOf("\n") + 1)
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

/** Hooks that record what a runtime reports; `native` waits for `answerNative`. */
export function recordingHooks() {
  const recorded = {
    dispatched: 0,
    started: [] as { sessionId: string; turnId: string }[],
    items: [] as Parameters<TurnHooks["item"]>[0][],
    asked: [] as unknown[],
    deadlines: [] as unknown[],
    created: [] as unknown[],
    offered: [] as unknown[],
    filed: [] as unknown[],
    reported: [] as unknown[],
    requested: [] as unknown[],
    listed: [] as unknown[],
    natives: [] as {
      itemId: string;
      answer: (a: StructuredQuestionAnswers) => void;
      release: () => void;
    }[],
    resolved: [] as string[],
    usages: [] as RunUsage[],
    halted: [] as ("ended" | "unconfirmed")[],
  };
  const hooks: TurnHooks = {
    dispatched: () => void recorded.dispatched++,
    writable: () => {},
    started: (at) => void recorded.started.push(at),
    item: (item) => void recorded.items.push(item),
    ask: (args) => {
      recorded.asked.push(args);
      return { text: "Question recorded.", success: true };
    },
    setDeadline: (args) => {
      recorded.deadlines.push(args);
      return { text: "Deadline set.", success: true };
    },
    createTask: (args) => {
      recorded.created.push(args);
      return { text: "Task started.", success: true };
    },
    offerNextSteps: (args) => {
      recorded.offered.push(args);
      return { text: "Next steps offered.", success: true };
    },
    fileFinding: (args) => {
      recorded.filed.push(args);
      return { text: "Finding filed.", success: true };
    },
    reportCheckFailed: (args) => {
      recorded.reported.push(args);
      return { text: "Check failure recorded.", success: true };
    },
    askStandingInstruction: (args) => {
      recorded.requested.push(args);
      return { text: "Request recorded.", success: true };
    },
    listStandingInstructions: (args) => {
      recorded.listed.push(args);
      return { text: "Standing instructions listed.", success: true };
    },
    native: ({ itemId }) =>
      new Promise((resolve, reject) =>
        recorded.natives.push({
          itemId,
          answer: resolve,
          release: () => reject(new Error("Dismissed")),
        }),
      ),
    nativeResolved: (itemId) => void recorded.resolved.push(itemId),
    usage: (report) => void recorded.usages.push(report),
    halted: (result) => void recorded.halted.push(result),
  };
  return { hooks, recorded };
}

/**
 * A push service that records every alert, answering `status` (201 by default; set per endpoint),
 * and browser subscriptions whose payloads it can decrypt (RFC 8291), as a browser would.
 */
export function recordingPush() {
  const sent: PushRequest[] = [];
  const status = new Map<string, number>();
  const browsers = new Map<
    string,
    { ecdh: ReturnType<typeof createECDH>; auth: Buffer }
  >();
  let respond:
    | ((request: PushRequest) => Promise<number | undefined>)
    | undefined;
  return {
    sent,
    status,
    /** Answers each send in place of `status` when set: it can hold or reject one. */
    set respond(answer: typeof respond) {
      respond = answer;
    },
    transport: (async (request) => {
      sent.push(request);
      return respond ? respond(request) : (status.get(request.endpoint) ?? 201);
    }) satisfies PushTransport,
    /**
     * A new browser subscription's endpoint and keys, as `PushSubscription.toJSON()` has them;
     * with `endpoint`, new keys for that endpoint, as a renewed subscription has.
     */
    subscription(
      endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
    ) {
      const ecdh = createECDH("prime256v1");
      ecdh.generateKeys();
      const auth = randomBytes(16);
      browsers.set(endpoint, { ecdh, auth });
      return {
        endpoint,
        keys: {
          p256dh: ecdh.getPublicKey().toString("base64url"),
          auth: auth.toString("base64url"),
        },
      };
    },
    /** The plaintext the browser behind `request.endpoint` reads from it. */
    decrypt(request: PushRequest): unknown {
      const browser = browsers.get(request.endpoint);
      assert.ok(browser, "a recorded subscription");
      const body = request.body;
      const salt = body.subarray(0, 16);
      const keyLength = body.readUInt8(20);
      const serverKey = body.subarray(21, 21 + keyLength);
      const sealed = body.subarray(21 + keyLength);
      const hkdf = (
        ikm: Buffer,
        salt: Buffer,
        info: string | Buffer,
        length: number,
      ) =>
        Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from(info), length));
      const ikm = hkdf(
        browser.ecdh.computeSecret(serverKey),
        browser.auth,
        Buffer.concat([
          Buffer.from("WebPush: info\0"),
          browser.ecdh.getPublicKey(),
          serverKey,
        ]),
        32,
      );
      const decipher = createDecipheriv(
        "aes-128-gcm",
        hkdf(ikm, salt, "Content-Encoding: aes128gcm\0", 16),
        hkdf(ikm, salt, "Content-Encoding: nonce\0", 12),
      );
      decipher.setAuthTag(sealed.subarray(-16));
      const padded = Buffer.concat([
        decipher.update(sealed.subarray(0, -16)),
        decipher.final(),
      ]);
      // The last record ends with the delimiter 2.
      assert.equal(padded.at(-1), 2);
      return JSON.parse(padded.subarray(0, -1).toString("utf8"));
    },
  };
}

/**
 * A fake MCP client: `mcp add|get|list|remove` as Claude Code, Codex and Antigravity answer
 * them, kept in each one's config file under $HOME. Every call is logged to
 * $HOME/client-calls.log, one JSON array per line.
 */
const fakeMcpClient = String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [client, mcp, verb, ...rest] = process.argv.slice(2);
const home = process.env.HOME;
appendFileSync(join(home, "client-calls.log"), JSON.stringify([client, mcp, verb, ...rest]) + "\n");
if (mcp !== "mcp") process.exit(2);
const fail = (message) => { process.stderr.write(message + "\n"); process.exit(1); };
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
const write = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const after = (args) => { if (args[0] !== "--") process.exit(2); return args.slice(1); };
if (client === "claude") {
  const file = join(process.env.CLAUDE_CONFIG_DIR ?? home, ".claude.json");
  const config = JSON.parse(read(file) ?? "{}");
  const servers = config.mcpServers ?? {};
  if (verb === "add") {
    if (rest.slice(0, 3).join(" ") !== "--scope user cab") process.exit(2);
    if (servers.cab) fail("MCP server cab already exists in user config");
    const [command, ...args] = after(rest.slice(3));
    write(file, json({ ...config, mcpServers: { ...servers, cab: { type: "stdio", command, args, env: {} } } }));
  } else if (verb === "get") {
    const server = servers[rest[0]];
    if (!server) fail("No MCP server named \"" + rest[0] + "\".");
    console.log(rest[0] + ":\n  Scope: User config (available in all your projects)\n  Status: ✘ Failed to connect\n  Type: stdio\n  Command: " + server.command + "\n  Args: " + server.args.join(" ") + "\n");
  } else if (verb === "remove") {
    if (rest.join(" ") !== "cab --scope user") process.exit(2);
    if (!servers.cab) fail("No MCP server named \"cab\" in user scope");
    delete servers.cab;
    write(file, json({ ...config, mcpServers: servers }));
  } else process.exit(2);
} else if (client === "codex") {
  const file = join(process.env.CODEX_HOME ?? join(home, ".codex"), "config.toml");
  const text = read(file) ?? "";
  const header = "[mcp_servers.cab]\n";
  const start = text.indexOf(header);
  const next = start < 0 ? -1 : text.indexOf("\n[", start);
  const end = next < 0 ? text.length : next + 1;
  const without = () => {
    const kept = text.slice(0, start) + text.slice(end);
    return text.slice(0, start).endsWith("\n\n") && end === text.length ? kept.slice(0, -1) : kept;
  };
  if (verb === "add") {
    if (rest[0] !== "cab") process.exit(2);
    const [command, ...args] = after(rest.slice(1));
    const base = start < 0 ? text : without();
    write(file, base + (base ? "\n" : "") + header + "command = " + JSON.stringify(command) + "\nargs = [" + args.map((a) => JSON.stringify(a)).join(", ") + "]\n");
  } else if (verb === "get") {
    if (rest.join(" ") !== "cab --json") process.exit(2);
    if (start < 0) fail("Error: No MCP server named 'cab' found.");
    const table = Object.fromEntries(text.slice(start + header.length, end).split("\n").filter(Boolean).map((line) => line.split(" = ")));
    console.log(json({ name: "cab", enabled: true, transport: { type: "stdio", command: JSON.parse(table.command), args: JSON.parse(table.args), env: null }, tool_timeout_sec: table.tool_timeout_sec ? Number(table.tool_timeout_sec) : null }));
  } else if (verb === "remove") {
    if (rest[0] !== "cab") process.exit(2);
    if (start < 0) console.log("No MCP server named 'cab' found.");
    else write(file, without());
  } else process.exit(2);
} else if (client === "agy") {
  const file = join(home, ".gemini", "config", "mcp_config.json");
  const config = JSON.parse(read(file) ?? "{}");
  const servers = config.mcpServers ?? {};
  if (verb === "add") {
    const [command, ...args] = after(rest.slice(1));
    write(file, json({ ...config, mcpServers: { ...servers, [rest[0]]: { args, command, disabled: false } } }));
  } else if (verb === "list") {
    const names = Object.keys(servers);
    if (!names.length) console.log("No MCP servers configured.");
    else console.log(["NAME  TYPE   STATUS   COMMAND/URL", ...names.map((n) => n + "  stdio  enabled  " + [servers[n].command, ...servers[n].args].join(" "))].join("\n"));
  } else if (verb === "remove") {
    if (!servers[rest[0]]) fail("Error: MCP server \"" + rest[0] + "\" not found");
    delete servers[rest[0]];
    write(file, json({ ...config, mcpServers: servers }));
  } else process.exit(2);
} else process.exit(2);
`;

/**
 * Writes the fake MCP client into `dir` and returns, for a client executable's name, the shell
 * line that hands its `mcp` calls to the fake.
 */
export async function fakeMcpClientDispatch(dir: string) {
  const script = join(dir, "fake-mcp-client.mjs");
  await writeFile(script, fakeMcpClient);
  return (name: string) =>
    `[ "$1" = mcp ] && exec ${shellWord(process.execPath)} ${shellWord(script)} ${shellWord(name)} "$@"`;
}

/** Fake `claude`, `codex` and `agy` executables in `dir` that answer only `mcp` calls. */
export async function fakeMcpClients(
  dir: string,
  names: readonly string[] = ["claude", "codex", "agy"],
) {
  const dispatch = await fakeMcpClientDispatch(dir);
  for (const name of names) {
    await writeFile(join(dir, name), `#!/bin/sh\n${dispatch(name)}\nexit 2\n`);
    await chmod(join(dir, name), 0o755);
  }
}

/** A cab on fake `gh` and `t3` commands and a test clock, with an operator and an agent's credential. */
export async function repositoryCab(t: Pick<TestContext, "after">) {
  let now = Date.now();
  const tools = await fakeRepositoryTools(t);
  const f = await createFixture(
    t,
    { agent: { runtime: "claude" }, sources: tools.sources },
    () => now,
  );
  const web = await f.startWeb();
  const operator = await sessionClient(web);
  const { token } = f.service.credentials.issue({
    name: "Lead bot",
    scope: "read-write",
  });
  const headers = { authorization: `Bearer ${token}` };
  const agent = {
    get: (path: string) => fetch(`${web.origin}${path}`, { headers }),
    post: (path: string, body: unknown) =>
      fetch(`${web.origin}${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
  const s = {
    f,
    tools,
    operator,
    agent,
    get now() {
      return now;
    },
    advance: (ms: number) => (now += ms),
    async repository(name = "octo/alpha", settings: object = {}) {
      const response = await operator.post(
        `${assistantApiPrefix}/repositories`,
        {
          name,
          leadThread: "lead-thread",
          ...settings,
        },
      );
      assert.equal(response.status, 200);
      return assistantRepositoryResponseSchema.parse(await response.json())
        .repository;
    },
    async add(body: object, status = 201) {
      const response = await agent.post(
        `${assistantApiPrefix}/repository-tasks`,
        {
          commandId: randomUUID(),
          repository: "octo/alpha",
          title: "Fix the sign",
          ...body,
        },
      );
      assert.equal(response.status, status);
      return assistantRepositoryTaskResponseSchema.parse(await response.json())
        .task;
    },
    async update(id: string, body: object) {
      const response = await agent.post(
        `${assistantApiPrefix}/repository-tasks/${id}/update`,
        body,
      );
      assert.equal(response.status, 200);
      return assistantRepositoryTaskResponseSchema.parse(await response.json())
        .task;
    },
    /** What an agent reads back, once cab has read GitHub and T3. */
    async list(name = "octo/alpha") {
      const response = await agent.get(
        `${assistantApiPrefix}/repository-tasks?repository=${encodeURIComponent(name)}`,
      );
      assert.equal(response.status, 200);
      return assistantRepositoryTasksResponseSchema.parse(
        await response.json(),
      );
    },
    today: async () =>
      assistantTodayResponseSchema.parse(
        await (await operator.get(`${assistantApiPrefix}/today`)).json(),
      ),
  };
  return s;
}
