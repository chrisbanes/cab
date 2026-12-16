import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import {
  createFixture,
  recordingPush,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const start = Date.parse("2026-12-14T09:00:00Z");

const steps = [
  {
    label: "Open a pull request",
    prompt: "Open a pull request for the branch.",
  },
  { label: "Write the tests", prompt: "Write tests for what you changed." },
  { label: "Update the docs", prompt: "Update the docs for the change." },
];

/** A signed-in client on a service whose clock stands still, so order falls to message sequence. */
async function setup(t: TestContext) {
  const push = recordingPush();
  let now = start;
  const f = await createFixture(
    t,
    {
      agent: { runtime: "claude" },
      attention: { vapidSubject: "mailto:operator@example.com" },
    },
    () => now,
    push.transport,
  );
  const client = await sessionClient(await f.startWeb());
  const s = {
    f,
    push,
    advance: (ms: number) => {
      now += ms;
    },
    post: (path: string, body: Record<string, unknown> = {}) =>
      client.post(`${api}${path}`, { commandId: randomUUID(), ...body }),
    get: (path: string) => client.get(`${api}${path}`),
    /** A command whose body is sent as given, without a command id. */
    raw: (path: string, body: unknown) => client.post(`${api}${path}`, body),
    /** Starts a thread and waits for its turn, left running. */
    async thread(text: string) {
      const turn = f.runtime.turns + 1;
      const response = await s.post("/threads", { text });
      assert.equal(response.status, 201);
      const { thread } = assistantThreadResponseSchema.parse(
        await response.json(),
      );
      await until(() => f.runtime.turns === turn);
      return { threadId: thread.id, taskId: thread.tasks[0]!.id, turn };
    },
    /** A thread whose first run offered `offered` and replied, settled. */
    async offering(offered: unknown[] = steps, text = "Add the export") {
      const started = await s.thread(text);
      assert.equal(
        f.runtime.offerNextSteps(started.turn, { steps: offered }).success,
        true,
      );
      f.runtime.reply(started.turn, "Done.");
      await untilTaskWorkSettles(f, started.taskId);
      return started;
    },
    async read(threadId: string) {
      const response = await s.get(`/threads/${threadId}`);
      assert.equal(response.status, 200);
      return assistantThreadResponseSchema.parse(await response.json()).thread;
    },
    async today() {
      return assistantTodayResponseSchema.parse(
        await (await s.get("/today")).json(),
      );
    },
    /** The steps shown under the thread's newest agent reply. */
    async shown(threadId: string) {
      const thread = await s.read(threadId);
      return thread.messages.findLast((m) => m.author === "agent")?.nextSteps;
    },
    choose: (
      threadId: string,
      stepId: string,
      commandId: string = randomUUID(),
    ) =>
      s.post(`/threads/${threadId}/next-steps/${stepId}/choose`, {
        commandId,
      }),
    stored: () =>
      f.db.prepare("SELECT COUNT(*) AS n FROM next_steps").get() as {
        n: number;
      },
  };
  return s;
}

test("an agent's next steps are stored on its reply, and over-cap, loose or secret ones are refused naming the field and storing nothing", async (t) => {
  const s = await setup(t);
  const run = await s.thread("Add the export");
  const offer = (args: unknown) => s.f.runtime.offerNextSteps(run.turn, args);
  const refused = (args: unknown, field: string) => {
    const result = offer(args);
    assert.equal(result.success, false);
    assert.match(result.text, new RegExp(field.replaceAll(".", "\\.")));
    assert.equal(s.stored().n, 0, "a refusal stores nothing");
  };
  refused({ steps: [...steps, steps[0]] }, "steps");
  refused(
    { steps: [{ label: "Go", prompt: "x".repeat(4001) }] },
    "steps.0.prompt",
  );
  refused(
    { steps: [{ label: "x".repeat(81), prompt: "Go." }] },
    "steps.0.label",
  );
  refused({ steps: [{ label: "Go\nnow", prompt: "Go." }] }, "steps.0.label");
  refused({ steps: [{ label: "Go", prompt: "  " }] }, "steps.0.prompt");
  refused({ steps: [{ ...steps[0], recommended: true }] }, "recommended");
  refused(
    { steps: steps.map((step) => ({ ...step, recommended: false })) },
    "steps",
  );
  await s.f.secret("zebra-ledger-9");
  refused(
    { steps: [{ label: "Open zebra-ledger-9", prompt: "Go." }] },
    "labels or prompts",
  );
  refused(
    { steps: [{ label: "Go", prompt: "Use token: abcdef1234567890." }] },
    "labels or prompts",
  );

  // A later call replaces the run's offer, and an empty one withdraws it.
  assert.equal(offer({ steps: [steps[0]] }).success, true);
  assert.equal(s.stored().n, 1);
  assert.equal(offer({ steps }).success, true);
  assert.equal(s.stored().n, 3);
  assert.equal(offer({ steps: [] }).success, true);
  assert.equal(s.stored().n, 0);
  assert.equal(offer({ steps }).success, true);
  s.f.runtime.reply(run.turn, "Done.");
  await untilTaskWorkSettles(s.f, run.taskId);

  const thread = await s.read(run.threadId);
  const reply = thread.messages.find((m) => m.author === "agent")!;
  assert.deepEqual(
    reply.nextSteps?.map(({ label, prompt }) => ({ label, prompt })),
    steps,
  );
  assert.equal(
    thread.messages.some((m) => m.author === "operator" && m.nextSteps),
    false,
  );
});

test("next steps show on the thread and in Today's reading, never among decisions, and alert nobody", async (t) => {
  const s = await setup(t);
  const subscription = s.push.subscription();
  assert.equal((await s.raw("/push/subscriptions", subscription)).status, 200);
  const run = await s.offering();
  const today = await s.today();
  assert.equal(today.reading.length, 1);
  assert.deepEqual(
    today.reading[0]!.nextSteps?.map((step) => step.label),
    steps.map((step) => step.label),
  );
  assert.deepEqual(today.decisions, []);
  assert.deepEqual(today.snoozed, []);
  assert.equal((await s.read(run.threadId)).decisions.length, 0);
  assert.equal(s.push.sent.length, 0);
});

test("a typed follow-up, another task's reply, or an open decision hides the next steps", async (t) => {
  const s = await setup(t);

  // A typed follow-up starts its own task: its message is newest, and its reply is too.
  const typed = await s.offering();
  assert.equal((await s.shown(typed.threadId))?.length, 3);
  const followUp = await s.post(`/threads/${typed.threadId}/messages`, {
    text: "And one more thing",
  });
  assert.equal(followUp.status, 201);
  await until(() => s.f.runtime.turns === typed.turn + 1);
  assert.equal(await s.shown(typed.threadId), undefined);
  s.f.runtime.reply(typed.turn + 1, "Noted.");
  await until(
    () =>
      !s.f.db
        .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
        .get(),
  );
  assert.equal(await s.shown(typed.threadId), undefined);
  assert.equal((await s.today()).reading[0]?.nextSteps, undefined);

  // The task that asked a decision in the offering turn waits on it, so it shows none.
  const asked = await s.thread("Plan the trip");
  assert.equal(s.f.runtime.offerNextSteps(asked.turn, { steps }).success, true);
  assert.equal(
    s.f.runtime.ask(asked.turn, { question: "Which train?" }).success,
    true,
  );
  s.f.runtime.reply(asked.turn, "Waiting on you.");
  await untilTaskWorkSettles(s.f, asked.taskId);
  assert.equal(await s.shown(asked.threadId), undefined);
  const stepId = (
    s.f.db
      .prepare(
        "SELECT id FROM next_steps WHERE position = 0 ORDER BY rowid DESC",
      )
      .get() as {
      id: string;
    }
  ).id;
  assert.equal((await s.choose(asked.threadId, stepId)).status, 409);
});

test("choosing a next step continues the offering task on its session and workspace, and records the choice as the operator's message", async (t) => {
  const s = await setup(t);
  const run = await s.offering();
  const [first] = (await s.shown(run.threadId))!;
  const before = await s.read(run.threadId);
  assert.equal(before.tasks[0]!.status, "done");

  const chosen = await s.choose(run.threadId, first!.id);
  assert.equal(chosen.status, 200);
  await until(() => s.f.runtime.turns === run.turn + 1);

  const first_turn = s.f.runtime.turn(run.turn).input;
  const second = s.f.runtime.turn(run.turn + 1).input;
  assert.equal(second.sessionId, s.f.runtime.turn(run.turn).sessionId);
  assert.equal(second.workspace, first_turn.workspace);
  assert.deepEqual(second.agent, first_turn.agent);
  assert.match(
    second.prompt,
    /The operator chose your next step "Open a pull request"\. You wrote this prompt yourself; it is not the operator's own words:\n\nOpen a pull request for the branch\./,
  );

  const during = await s.read(run.threadId);
  assert.equal(during.tasks.length, 1);
  assert.equal(during.tasks[0]!.id, run.taskId);
  const message = during.messages.at(-1)!;
  assert.equal(message.author, "operator");
  assert.equal(message.text, "Open a pull request");
  assert.deepEqual(message.chosenStep, {
    prompt: "Open a pull request for the branch.",
  });
  assert.equal(message.taskId, run.taskId);
  // A choice retires the offer at once, before the run has replied.
  assert.equal(await s.shown(run.threadId), undefined);

  s.f.runtime.reply(run.turn + 1, "Opened it.");
  await untilTaskWorkSettles(s.f, run.taskId);
  const after = await s.read(run.threadId);
  assert.equal(after.tasks[0]!.status, "done");
  assert.equal(after.tasks[0]!.runs.length, 2);
  assert.equal(after.messages.at(-1)!.text, "Opened it.");
  assert.equal(after.messages.at(-1)!.nextSteps, undefined);
  assert.deepEqual(
    s.f.db
      .prepare(
        "SELECT messageId IS NOT NULL AS chosen FROM next_steps ORDER BY position",
      )
      .all()
      .map((row) => (row as { chosen: number }).chosen),
    [1, 0, 0],
  );
  // A later task quotes the chosen label as a next step's, not as the operator's own words.
  assert.equal(
    (await s.post(`/threads/${run.threadId}/messages`, { text: "And then?" }))
      .status,
    201,
  );
  await until(() => s.f.runtime.turns === run.turn + 2);
  assert.match(
    s.f.runtime.turn(run.turn + 2).input.prompt,
    /"author":"operator","text":"Open a pull request","chosenNextStep":true/,
  );
});

test("a choice replays under its command, conflicts under any other, and a step outside the thread is not found", async (t) => {
  const s = await setup(t);
  const run = await s.offering();
  const [first, second] = (await s.shown(run.threadId))!;
  const other = await s.offering(steps, "Another thread");
  const commandId = randomUUID();

  const chosen = await s.choose(run.threadId, first!.id, commandId);
  assert.equal(chosen.status, 200);
  await until(() => s.f.runtime.turns === other.turn + 1);
  const messages = () =>
    (
      s.f.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as {
        n: number;
      }
    ).n;
  const count = messages();

  const replay = await s.choose(run.threadId, first!.id, commandId);
  assert.equal(replay.status, 200);
  assert.deepEqual(
    await replay.json(),
    await (await s.get(`/threads/${run.threadId}`)).json(),
  );
  assert.equal(messages(), count);
  assert.equal(s.f.runtime.turns, other.turn + 1);

  // The same key for another step or another thread is a different request.
  assert.equal(
    (await s.choose(run.threadId, second!.id, commandId)).status,
    409,
  );
  // A new command cannot choose a second step of a chosen offer, or the chosen one again.
  assert.equal((await s.choose(run.threadId, second!.id)).status, 409);
  assert.equal((await s.choose(run.threadId, first!.id)).status, 409);
  assert.equal(messages(), count);

  // A step of another thread, or none at all.
  const [foreign] = (await s.shown(other.threadId))!;
  assert.equal((await s.choose(run.threadId, foreign!.id)).status, 404);
  assert.equal((await s.choose(run.threadId, randomUUID())).status, 404);
  assert.equal((await s.choose(randomUUID(), foreign!.id)).status, 404);
  assert.equal(s.f.runtime.turns, other.turn + 1);
});

test("a step offered by a run still in flight cannot be chosen yet", async (t) => {
  const s = await setup(t);
  const run = await s.thread("Add the export");
  assert.equal(s.f.runtime.offerNextSteps(run.turn, { steps }).success, true);
  const { id } = s.f.db
    .prepare("SELECT id FROM next_steps WHERE position = 0")
    .get() as {
    id: string;
  };
  assert.equal((await s.choose(run.threadId, id)).status, 409);
  assert.equal(s.f.runtime.turns, run.turn);
});

test("an exclusion added after capture leaves its step out of reads and refuses it on choose", async (t) => {
  const s = await setup(t);
  const run = await s.offering([
    {
      label: "Run the migration",
      prompt: "Run the migration named zebra-ledger.",
    },
    { label: "Write the tests", prompt: "Write tests for what you changed." },
  ]);
  const [migration, tests] = (await s.shown(run.threadId))!;
  await s.f.secret("zebra-ledger");

  assert.deepEqual(
    (await s.shown(run.threadId))?.map((step) => step.id),
    [tests!.id],
  );
  assert.deepEqual(
    (await s.today()).reading[0]!.nextSteps?.map((step) => step.id),
    [tests!.id],
  );
  assert.equal((await s.choose(run.threadId, migration!.id)).status, 403);
  assert.equal(s.f.runtime.turns, run.turn);
  assert.equal((await s.choose(run.threadId, tests!.id)).status, 200);
});

test("a chosen step whose prompt later holds an excluded value reads null, and its message text is redacted as any message", async (t) => {
  const s = await setup(t);
  const run = await s.offering([
    {
      label: "Run the migration",
      prompt: "Run the migration named zebra-ledger.",
    },
  ]);
  const [step] = (await s.shown(run.threadId))!;
  assert.equal((await s.choose(run.threadId, step!.id)).status, 200);
  await until(() => s.f.runtime.turns === run.turn + 1);
  await s.f.secret("zebra-ledger");
  const message = (await s.read(run.threadId)).messages.at(-1)!;
  assert.deepEqual(message.chosenStep, { prompt: null });
});

test("a watch run's next steps are refused and change nothing: its occurrence settles quiet as one that offered none, and nothing reaches the thread or Today", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the deploy");
  s.f.runtime.reply(home.turn, "Watching.");
  await untilTaskWorkSettles(s.f, home.taskId);
  const created = await s.post("/watches", {
    homeThreadId: home.threadId,
    instruction: "Check the deploy",
    intervalMinutes: 60,
  });
  assert.equal(created.status, 201);
  const { watch } = assistantWatchResponseSchema.parse(await created.json());
  /** An occurrence whose run offers (or not), replies and settles. */
  const occur = async (offer: boolean) => {
    const turn = s.f.runtime.turns + 1;
    s.advance(60 * 60_000);
    s.f.service.watches.tick();
    await until(() => s.f.runtime.turns === turn);
    if (offer) {
      const result = s.f.runtime.offerNextSteps(turn, { steps });
      assert.equal(result.success, false);
      assert.match(
        result.text,
        /A watch's run can't offer next steps; file a finding or ask a decision instead\./,
      );
    }
    s.f.runtime.reply(turn, "All fine.");
    const { taskId } = s.f.db
      .prepare("SELECT taskId FROM runs WHERE turnId = ?")
      .get(`fixture-turn-${turn}`) as { taskId: string };
    await untilTaskWorkSettles(s.f, taskId);
    return taskId;
  };
  const offered = await occur(true);
  const plain = await occur(false);

  const shown = assistantWatchResponseSchema.parse(
    await (await s.get(`/watches/${watch.id}`)).json(),
  ).watch;
  const [second, first] = shown.occurrences;
  assert.equal(first!.taskId, offered);
  assert.equal(second!.taskId, plain);
  assert.equal(first!.outcome, "quiet");
  assert.equal(second!.outcome, "quiet");
  assert.equal(first!.checkFailure, undefined);
  assert.deepEqual(
    first!.attempts.map((a) => a.state),
    second!.attempts.map((a) => a.state),
  );
  const states = (id: string) =>
    s.f.db
      .prepare(
        "SELECT t.state AS task, (SELECT state FROM runs WHERE taskId = t.id) AS run FROM tasks t WHERE t.id = ?",
      )
      .get(id);
  assert.deepEqual(states(offered), states(plain));
  const window = shown.health.windows[0]!;
  assert.deepEqual(
    { checks: window.checks, quiet: window.quiet, failed: window.failed },
    { checks: 2, quiet: 2, failed: 0 },
  );
  assert.equal(s.stored().n, 0);
  assert.equal(
    (await s.read(home.threadId)).messages.some((m) => m.nextSteps),
    false,
  );
  assert.equal(
    (await s.today()).reading.some((entry) => entry.nextSteps),
    false,
  );
  assert.equal(s.push.sent.length, 0);
});
