import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { contextRules } from "../server/context.js";
import {
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import {
  createFixture,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const minute = 60_000;
const start = Date.parse("2026-12-14T09:00:00Z");

/** A signed-in client on a service whose clock the test drives. */
async function setup(
  t: TestContext,
  config: Parameters<typeof createFixture>[1] = {
    agent: { runtime: "claude" },
  },
) {
  let now = start;
  const f = await createFixture(t, config, () => now);
  let client = await sessionClient(await f.startWeb());
  const s = {
    f,
    now: () => now,
    /** Restarts the service, as recovery after a crash or upgrade does. */
    async restart() {
      await f.reopen();
      await this.connect();
    },
    /** Serves the service as it is now open, and signs in again. */
    async connect() {
      client = await sessionClient(await f.startWeb());
    },
    advance: (ms: number) => {
      now += ms;
    },
    post: (path: string, body: Record<string, unknown>) =>
      client.post(`${api}${path}`, body),
    get: (path: string) => client.get(`${api}${path}`),
    async watch(id: string) {
      return assistantWatchResponseSchema.parse(
        await (await client.get(`${api}/watches/${id}`)).json(),
      ).watch;
    },
    async readThread(threadId: string) {
      return assistantThreadResponseSchema.parse(
        await (await client.get(`${api}/threads/${threadId}`)).json(),
      ).thread;
    },
    /** Starts a thread whose task's turn is left running. */
    async thread(text: string) {
      const turn = f.runtime.turns + 1;
      const response = await s.post("/threads", {
        commandId: randomUUID(),
        text,
      });
      assert.equal(response.status, 201);
      const { thread } = assistantThreadResponseSchema.parse(
        await response.json(),
      );
      await until(() => f.runtime.turns === turn);
      return { threadId: thread.id, taskId: thread.tasks[0]!.id, turn };
    },
    /** Stops the task; returns the status and, when it succeeded, the thread. */
    async stop(threadId: string, taskId: string, commandId = randomUUID()) {
      const response = await s.post(
        `/threads/${threadId}/tasks/${taskId}/stop`,
        { commandId },
      );
      const json = await response.json();
      return {
        status: response.status,
        thread: response.ok
          ? assistantThreadResponseSchema.parse(json).thread
          : undefined,
        code: response.ok
          ? undefined
          : (json as { error: { code: string } }).error.code,
      };
    },
    count: (table: string, where = "1") =>
      (
        f.db
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
          .get() as { n: number }
      ).n,
    agentMessages: (taskId: string) =>
      (
        f.db
          .prepare(
            "SELECT COUNT(*) AS n FROM messages WHERE taskId = ? AND author = 'agent'",
          )
          .get(taskId) as { n: number }
      ).n,
  };
  return s;
}

test("stopping a running task interrupts its turn, records no reply, reads as stopped and raises the revision; a follow-up is accepted", async (t) => {
  const s = await setup(t);
  const task = await s.thread("Summarise the long report");
  const before = await s.readThread(task.threadId);
  assert.equal(before.tasks[0]!.status, "running");
  assert.equal(before.tasks[0]!.runs[0]!.startedAt, start);
  assert.equal(before.tasks[0]!.runs[0]!.finishedAt, null);

  s.advance(minute);
  const stopped = await s.stop(task.threadId, task.taskId);
  assert.equal(stopped.status, 200);
  assert.equal(s.f.runtime.turn(task.turn).interrupted, true);
  await untilTaskWorkSettles(s.f, task.taskId);

  const thread = await s.readThread(task.threadId);
  const read = thread.tasks[0]!;
  assert.equal(read.status, "cancelled");
  assert.equal(read.stoppedAt, start + minute);
  // The runtime confirmed its agent stopped.
  assert.equal(read.agentStop, undefined);
  // Still `failed` for v1 clients; `stoppedAt` marks it as the operator's stop.
  assert.equal(read.runs[0]!.status, "failed");
  assert.equal(read.runs[0]!.stoppedAt, read.stoppedAt);
  assert.equal(read.runs[0]!.finishedAt, start + minute);
  assert.equal(s.agentMessages(task.taskId), 0);
  assert.ok(thread.context.revision > before.context.revision);

  // Nothing is in flight now, so the thread takes a follow-up and runs it.
  const turn = s.f.runtime.turns + 1;
  const followUp = await s.post(`/threads/${task.threadId}/messages`, {
    commandId: randomUUID(),
    text: "Just the first page, then",
  });
  assert.equal(followUp.status, 201);
  await until(() => s.f.runtime.turns === turn);
});

test("a follow-up quotes a stopped task's request as stopped by the operator and a completed task's as ordinary", async (t) => {
  const s = await setup(t);
  const first = await s.thread("Check the forecast");
  s.f.runtime.reply(first.turn, "Sunny all week.");
  await untilTaskWorkSettles(s.f, first.taskId);

  const turn = s.f.runtime.turns + 1;
  const second = await s.post(`/threads/${first.threadId}/messages`, {
    commandId: randomUUID(),
    text: "Delete the old branches",
  });
  assert.equal(second.status, 201);
  await until(() => s.f.runtime.turns === turn);
  const running = (await s.readThread(first.threadId)).tasks.at(-1)!;
  assert.equal((await s.stop(first.threadId, running.id)).status, 200);
  await untilTaskWorkSettles(s.f, running.id);

  const followTurn = s.f.runtime.turns + 1;
  await s.post(`/threads/${first.threadId}/messages`, {
    commandId: randomUUID(),
    text: "ok",
  });
  await until(() => s.f.runtime.turns === followTurn);
  const prompt = s.f.runtime.prompts.at(-1)!;
  assert.match(
    prompt,
    /\{"author":"operator","text":"Delete the old branches","stoppedByOperator":true\}/,
  );
  assert.match(prompt, /"text":"Check the forecast"\}/);
  assert.match(prompt, /"text":"Sunny all week\."\}/);
  assert.equal(prompt.match(/stoppedByOperator":true/g)?.length, 1);
  assert.ok(prompt.includes(contextRules.at(-1)!));
});

test("a task stopped before its prompt is handed over never starts a turn", async (t) => {
  const s = await setup(t);
  let release!: () => void;
  s.f.runtime.beforeDispatch = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const response = await s.post("/threads", {
    commandId: randomUUID(),
    text: "Draft the newsletter",
  });
  const { thread } = assistantThreadResponseSchema.parse(await response.json());
  const taskId = thread.tasks[0]!.id;
  await until(() => release !== undefined);
  assert.equal((await s.readThread(thread.id)).tasks[0]!.status, "running");

  assert.equal((await s.stop(thread.id, taskId)).status, 200);
  release();
  await untilTaskWorkSettles(s.f, taskId);

  assert.equal(s.f.runtime.turns, 0);
  const run = s.f.db
    .prepare("SELECT state, dispatchedAt FROM runs WHERE taskId = ?")
    .get(taskId) as { state: string; dispatchedAt: number | null };
  assert.deepEqual({ ...run }, { state: "failed", dispatchedAt: null });
  const read = (await s.readThread(thread.id)).tasks[0]!;
  assert.equal(read.status, "cancelled");
  // No agent ever had the prompt, so none is acting.
  assert.equal(read.agentStop, undefined);
  // Still `failed` for v1 clients; `stoppedAt` marks it as the operator's stop.
  assert.equal(read.runs[0]!.status, "failed");
  assert.equal(read.runs[0]!.stoppedAt, read.stoppedAt);
});

test("a stop replayed returns the thread and writes nothing more; its key on another task conflicts; an unknown task is not found", async (t) => {
  const s = await setup(t);
  const task = await s.thread("Plan the trip");
  const other = await s.thread("Book the hotel");
  const commandId = randomUUID();
  const first = await s.stop(task.threadId, task.taskId, commandId);
  assert.equal(first.status, 200);
  await untilTaskWorkSettles(s.f, task.taskId);
  const stops = s.count("task_stops");
  const receipts = s.count("receipts");
  const revision = (await s.readThread(task.threadId)).context.revision;

  const replay = await s.stop(task.threadId, task.taskId, commandId);
  assert.equal(replay.status, 200);
  assert.equal(replay.thread!.tasks[0]!.status, "cancelled");
  assert.equal(replay.thread!.context.revision, revision);
  assert.equal(s.count("task_stops"), stops);
  assert.equal(s.count("receipts"), receipts);

  const reused = await s.stop(other.threadId, other.taskId, commandId);
  assert.deepEqual([reused.status, reused.code], [409, "conflict"]);
  assert.equal(s.f.runtime.turn(other.turn).interrupted, false);

  // Another thread's task, and a task that does not exist, are not in this thread.
  for (const taskId of [other.taskId, randomUUID()]) {
    const missing = await s.stop(task.threadId, taskId);
    assert.deepEqual([missing.status, missing.code], [404, "not-found"]);
  }
  assert.equal(s.count("task_stops"), stops);
});

test("a turn that completes before the stop keeps its reply, and the stop changes nothing", async (t) => {
  const s = await setup(t);
  const task = await s.thread("Check the forecast");
  s.f.runtime.reply(task.turn, "Sunny all week.");
  await untilTaskWorkSettles(s.f, task.taskId);
  const before = await s.readThread(task.threadId);

  const stopped = await s.stop(task.threadId, task.taskId);
  assert.equal(stopped.status, 200);
  const read = stopped.thread!.tasks[0]!;
  assert.equal(read.status, "done");
  assert.equal(read.stoppedAt, undefined);
  assert.equal(read.runs[0]!.status, "done");
  assert.equal(read.runs[0]!.stoppedAt, undefined);
  assert.equal(stopped.thread!.context.revision, before.context.revision);
  assert.equal(s.agentMessages(task.taskId), 1);
  assert.equal(s.count("task_stops"), 0);
  assert.equal(
    s.f.db.prepare("SELECT state FROM tasks WHERE id = ?").get(task.taskId)
      ?.state,
    "open",
  );
});

test("a turn that completes after the stop records no reply, and its tools are refused", async (t) => {
  const s = await setup(t);
  s.f.runtime.holdInterrupts = true;
  const task = await s.thread("Reconcile the accounts");
  assert.equal((await s.stop(task.threadId, task.taskId)).status, 200);
  assert.equal(s.f.runtime.turn(task.turn).interrupted, true);

  const questions = s.count("questions");
  const tasks = s.count("tasks");
  const asked = s.f.runtime.ask(task.turn, { question: "Which account?" });
  assert.deepEqual(asked, {
    success: false,
    text: "Request refused. The task was stopped.",
  });
  const created = s.f.runtime.createTask(task.turn, {
    key: "split",
    title: "Reconcile savings",
    brief: "Reconcile the savings account",
  });
  assert.equal(created.success, false);
  assert.equal(s.count("questions"), questions);
  assert.equal(s.count("tasks"), tasks);

  s.f.runtime.reply(task.turn, "All reconciled.");
  await untilTaskWorkSettles(s.f, task.taskId);
  assert.equal(s.agentMessages(task.taskId), 0);
  const read = (await s.readThread(task.threadId)).tasks[0]!;
  assert.equal(read.status, "cancelled");
  // The runtime never said its agent stopped, and the agent had the prompt.
  assert.equal(read.agentStop, "unconfirmed");
  // Still `failed` for v1 clients; `stoppedAt` marks it as the operator's stop.
  assert.equal(read.runs[0]!.status, "failed");
  assert.equal(read.runs[0]!.stoppedAt, read.stoppedAt);
});

test("a stopped watch occurrence reads cancelled with a stopped attempt, never a watch failure", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Release notes home");
  s.f.runtime.reply(home.turn, "Noted.");
  await untilTaskWorkSettles(s.f, home.taskId);
  const created = await s.post("/watches", {
    commandId: randomUUID(),
    homeThreadId: home.threadId,
    instruction: "Check the release status",
    intervalMinutes: 60,
  });
  assert.equal(created.status, 201);
  const { watch } = assistantWatchResponseSchema.parse(await created.json());
  const turn = s.f.runtime.turns + 1;
  s.advance(60 * minute);
  s.f.service.watches.tick();
  await until(() => s.f.runtime.turns === turn);
  const occurrence = (await s.watch(watch.id)).occurrences[0]!;

  s.advance(minute);
  assert.equal((await s.stop(home.threadId, occurrence.taskId)).status, 200);
  await untilTaskWorkSettles(s.f, occurrence.taskId);

  const after = await s.watch(watch.id);
  assert.equal(after.occurrences[0]!.outcome, "cancelled");
  assert.deepEqual(
    after.occurrences[0]!.attempts.map((a) => [a.state, a.stoppedAt]),
    [["failed", start + 61 * minute]],
  );
  assert.equal(after.health.windows[0]!.failed, 0);
  assert.equal(after.health.windows[0]!.cancelled, 1);
  assert.equal(after.health.lastRun?.outcome, "cancelled");
  const cancelledAt = s.f.db
    .prepare("SELECT cancelledAt FROM watch_occurrences WHERE taskId = ?")
    .get(occurrence.taskId)?.cancelledAt;
  assert.equal(cancelledAt, start + 61 * minute);
});

test("a task with no run yet stops before any turn starts, and none starts after a restart", async (t) => {
  // No agent configured: the task waits with no run.
  const s = await setup(t, {});
  const response = await s.post("/threads", {
    commandId: randomUUID(),
    text: "Sort the photos",
  });
  const { thread } = assistantThreadResponseSchema.parse(await response.json());
  const taskId = thread.tasks[0]!.id;
  assert.equal(thread.tasks[0]!.runs.length, 0);

  const stopped = await s.stop(thread.id, taskId);
  assert.equal(stopped.status, 200);
  assert.equal(stopped.thread!.tasks[0]!.status, "cancelled");
  assert.equal(stopped.thread!.tasks[0]!.stoppedAt, start);
  assert.equal(stopped.thread!.tasks[0]!.agentStop, undefined);

  // An agent configured afterwards and a restart's recovery start nothing for it.
  await s.f.configure({ agent: { runtime: "claude" } });
  await s.restart();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.f.runtime.turns, 0);
  assert.equal(s.count("runs"), 0);
});

test("a stop releases the turn's waiting native question without an answer", async (t) => {
  const s = await setup(t);
  s.f.runtime.holdInterrupts = true;
  const task = await s.thread("Pick the seats");
  const native = s.f.runtime.native(task.turn, [
    {
      id: "seat",
      header: "Seat",
      question: "Window or aisle?",
      isOther: false,
      isSecret: false as const,
      options: [{ label: "Window", description: "Sit by the window" }],
    },
  ]);
  await until(() => s.count("questions") === 1);

  assert.equal((await s.stop(task.threadId, task.taskId)).status, 200);
  assert.ok((await native) instanceof Error);
  const thread = await s.readThread(task.threadId);
  assert.equal(thread.decisions[0]!.status, "withdrawn");
});

test("stopping a task a watch cancelled while its turn runs changes nothing and keeps its reply", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Release notes home");
  s.f.runtime.reply(home.turn, "Noted.");
  await untilTaskWorkSettles(s.f, home.taskId);
  const created = await s.post("/watches", {
    commandId: randomUUID(),
    homeThreadId: home.threadId,
    instruction: "Check the release status",
    intervalMinutes: 60,
  });
  const { watch } = assistantWatchResponseSchema.parse(await created.json());
  const turn = s.f.runtime.turns + 1;
  s.advance(60 * minute);
  s.f.service.watches.tick();
  await until(() => s.f.runtime.turns === turn);
  const occurrence = (await s.watch(watch.id)).occurrences[0]!;
  const cancelled = await s.post(
    `/watches/${watch.id}/occurrences/${occurrence.id}/cancel`,
    { commandId: randomUUID() },
  );
  assert.equal(cancelled.status, 200);

  const stopped = await s.stop(home.threadId, occurrence.taskId);
  assert.equal(stopped.status, 200);
  assert.equal(s.f.runtime.turn(turn).interrupted, false);
  assert.equal(s.count("task_stops"), 0);

  // The turn goes on and its reply is recorded, as for any cancelled occurrence.
  s.f.runtime.reply(turn, "Release 1.2 is out.");
  await untilTaskWorkSettles(s.f, occurrence.taskId);
  assert.equal(s.agentMessages(occurrence.taskId), 1);
});

test("a task owed an answer that no run carries yet stops, and the answer is never delivered", async (t) => {
  const s = await setup(t);
  const task = await s.thread("Plan the commute");
  s.f.runtime.ask(task.turn, { question: "Which train should I take?" });
  s.f.runtime.reply(task.turn, "One question first.");
  await untilTaskWorkSettles(s.f, task.taskId);
  // The answer is saved before the service starts, then config.json turns invalid, so
  // no run is scheduled to carry it.
  await s.f.reopen({ recover: false });
  const open = (await s.f.service.assistant.today(s.f.service.access()))
    .decisions[0]!;
  await s.f.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    s.f.service.access(),
    () => {},
  );
  // The file breaks while running: a start would be refused.
  await writeFile(join(s.f.dataDir, "config.json"), "{ not json");
  s.f.service.start();
  await s.connect();
  assert.equal(s.count("runs", `taskId = '${task.taskId}'`), 1);
  assert.equal((await s.readThread(task.threadId)).tasks[0]!.status, "waiting");
  // Once config.json is valid again the task reads queued and offers Stop.
  await s.f.configure({ agent: { runtime: "claude" } });
  assert.equal((await s.readThread(task.threadId)).tasks[0]!.status, "queued");

  const stopped = await s.stop(task.threadId, task.taskId);
  assert.equal(stopped.status, 200);
  assert.equal(stopped.thread!.tasks[0]!.status, "cancelled");
  assert.equal(stopped.thread!.tasks[0]!.stoppedAt, start);

  await s.restart();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.f.runtime.turns, 1);
  assert.equal(s.count("runs", `taskId = '${task.taskId}'`), 1);
});

test("a stop with no run in flight marks no earlier failed run as stopped, even one that failed in the same millisecond", async (t) => {
  const s = await setup(t);
  const task = await s.thread("Plan the commute");
  s.f.runtime.ask(task.turn, { question: "Which train should I take?" });
  s.f.runtime.reply(task.turn, "One question first.");
  await untilTaskWorkSettles(s.f, task.taskId);
  const open = (await s.readThread(task.threadId)).decisions[0]!;

  // The run carrying the answer fails before dispatch, so the answer stays owed.
  s.f.runtime.refuseNext = true;
  const answered = await s.post(`/decisions/${open.id}/answer`, {
    commandId: randomUUID(),
    expectedRevision: open.revision,
    answers: { answer: { optionIds: [], text: "The 9:15" } },
  });
  assert.equal(answered.status, 200);
  await until(
    () =>
      s.count("runs", `taskId = '${task.taskId}' AND state = 'failed'`) === 1,
  );
  await untilTaskWorkSettles(s.f, task.taskId);

  // In the same millisecond as that failure: the clock alone cannot tell them apart.
  const stopped = await s.stop(task.threadId, task.taskId);
  assert.equal(stopped.status, 200);
  const read = stopped.thread!.tasks[0]!;
  assert.equal(read.status, "cancelled");
  assert.equal(read.stoppedAt, start);
  assert.equal(read.runs[1]!.finishedAt, start);
  assert.deepEqual(
    read.runs.map((r) => [r.status, r.stoppedAt]),
    [
      ["done", undefined],
      ["failed", undefined],
    ],
  );
});

test("a watch finding the operator stops keeps its earlier reply in Today's reading until a newer version of its event is filed", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Release notes home");
  s.f.runtime.reply(home.turn, "Noted.");
  await untilTaskWorkSettles(s.f, home.taskId);
  const created = await s.post("/watches", {
    commandId: randomUUID(),
    homeThreadId: home.threadId,
    instruction: "Check the mail for anything needing me",
    intervalMinutes: 60,
  });
  assert.equal(created.status, 201);
  const run = s.f.runtime.turns + 1;
  s.advance(60 * minute);
  s.f.service.watches.tick();
  await until(() => s.f.runtime.turns === run);

  const turn = run + 1;
  const filed = s.f.runtime.fileFinding(run, {
    subjects: ["https://insurer.example/policies/H-1001"],
    event: "renewal-notice-2026",
    change: "issued",
    title: "Renew the home insurance",
    brief: "The home policy renews on 1 January. Compare the quote.",
  });
  assert.equal(filed.success, true, filed.text);
  await until(() => s.f.runtime.turns === turn);
  const finding = s.f.db
    .prepare(
      "SELECT t.id AS taskId, t.threadId FROM runs r JOIN tasks t ON t.id = r.taskId WHERE r.turnId = ?",
    )
    .get(`fixture-turn-${turn}`) as { taskId: string; threadId: string };
  s.f.runtime.ask(turn, { question: "Should I pay annually?" });
  s.advance(1000);
  s.f.runtime.reply(turn, "Renew at last year's price.");
  await untilTaskWorkSettles(s.f, finding.taskId);

  // The answer starts a later run on the finding's task, which the operator stops.
  const open = (await s.readThread(finding.threadId)).decisions[0]!;
  const later = s.f.runtime.turns + 1;
  const answered = await s.post(`/decisions/${open.id}/answer`, {
    commandId: randomUUID(),
    expectedRevision: open.revision,
    answers: { answer: { optionIds: [], text: "Yes" } },
  });
  assert.equal(answered.status, 200);
  await until(() => s.f.runtime.turns === later);
  assert.equal((await s.stop(finding.threadId, finding.taskId)).status, 200);
  await untilTaskWorkSettles(s.f, finding.taskId);

  const today = assistantTodayResponseSchema.parse(
    await (await s.get("/today")).json(),
  );
  assert.deepEqual(
    today.reading
      .filter((r) => r.threadId === finding.threadId)
      .map((r) => r.text),
    ["Renew at last year's price."],
  );

  // A newer version of the event replaces it at once, though its own turn has not replied yet.
  const v2 = s.f.runtime.turns + 1;
  const amended = s.f.runtime.fileFinding(run, {
    subjects: ["https://insurer.example/policies/H-1001"],
    event: "renewal-notice-2026",
    change: "amended",
    title: "Renew the home insurance at the amended price",
    brief: "The insurer amended the renewal quote.",
  });
  assert.equal(amended.success, true, amended.text);
  await until(() => s.f.runtime.turns === v2);
  const after = assistantTodayResponseSchema.parse(
    await (await s.get("/today")).json(),
  );
  assert.deepEqual(
    after.reading.filter((r) => r.threadId === finding.threadId),
    [],
  );
});

test("the run a stop ended reads stopped even when the clock went back before it finished", async (t) => {
  const s = await setup(t);
  s.f.runtime.holdInterrupts = true;
  const task = await s.thread("Tidy the inbox");
  s.advance(minute);
  assert.equal((await s.stop(task.threadId, task.taskId)).status, 200);
  s.advance(-2 * minute);
  s.f.runtime.reply(task.turn, "Tidied.");
  await untilTaskWorkSettles(s.f, task.taskId);
  const run = (await s.readThread(task.threadId)).tasks[0]!.runs[0]!;
  assert.equal(run.status, "failed");
  assert.equal(run.finishedAt, start - minute);
  assert.equal(run.stoppedAt, start + minute);
});

test("a stop reads its agent as ending until the runtime confirms it ended, then as stopped", async (t) => {
  const s = await setup(t);
  s.f.runtime.holdInterrupts = true;
  const task = await s.thread("Compress the archive");
  assert.equal(
    (await s.readThread(task.threadId)).tasks[0]!.agentStop,
    undefined,
  );

  const stopped = await s.stop(task.threadId, task.taskId);
  assert.equal(stopped.thread!.tasks[0]!.agentStop, "ending");
  assert.equal(
    (await s.readThread(task.threadId)).tasks[0]!.agentStop,
    "ending",
  );

  s.f.runtime.halted(task.turn, "ended");
  assert.equal(
    (await s.readThread(task.threadId)).tasks[0]!.agentStop,
    undefined,
  );
  s.f.runtime.complete(task.turn, "failed");
  await untilTaskWorkSettles(s.f, task.taskId);
  const read = (await s.readThread(task.threadId)).tasks[0]!;
  assert.equal(read.agentStop, undefined);
  assert.equal(read.stoppedAt, start);
});

test("a stop whose agent the runtime can't confirm ended reads unconfirmed, a later confirmation clears it, and a restart ends it", async (t) => {
  const s = await setup(t);
  s.f.runtime.holdInterrupts = true;
  const first = await s.thread("Compress the archive");
  const second = await s.thread("Rotate the logs");
  await s.stop(first.threadId, first.taskId);
  await s.stop(second.threadId, second.taskId);

  for (const task of [first, second]) {
    s.f.runtime.halted(task.turn, "unconfirmed");
    s.f.runtime.complete(task.turn, "failed");
    await untilTaskWorkSettles(s.f, task.taskId);
    assert.equal(
      (await s.readThread(task.threadId)).tasks[0]!.agentStop,
      "unconfirmed",
    );
  }
  // A runtime may confirm after its turn settled.
  s.f.runtime.halted(first.turn, "ended");
  assert.equal(
    (await s.readThread(first.threadId)).tasks[0]!.agentStop,
    undefined,
  );

  // Stopping the service ends every agent it ran.
  await s.restart();
  const read = (await s.readThread(second.threadId)).tasks[0]!;
  assert.equal(read.agentStop, undefined);
  assert.equal(read.status, "cancelled");
});

test("a decision withdrawn by stopping its task stays withdrawn, not expired, once its expiry passes", async (t) => {
  const s = await setup(t);
  const task = await s.thread("Book the meeting room");
  assert.equal(
    s.f.runtime.ask(task.turn, {
      question: "Hold the room?",
      expiresAt: new Date(start + 60 * minute).toISOString(),
    }).success,
    true,
  );
  s.advance(minute);
  assert.equal((await s.stop(task.threadId, task.taskId)).status, 200);
  await untilTaskWorkSettles(s.f, task.taskId);
  const read = async () => ({
    decision: (await s.readThread(task.threadId)).decisions[0],
    updatedAt: (
      await s.f.service.assistant.inbox(s.f.service.access())
    ).rows.find((r) => r.threadId === task.threadId)?.updatedAt,
  });
  const stopped = await read();
  assert.deepEqual(
    [stopped.decision?.status, stopped.decision?.disposedAt],
    ["withdrawn", null],
  );

  s.advance(2 * 60 * minute);
  assert.deepEqual(await read(), stopped);
});
