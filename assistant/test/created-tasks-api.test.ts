import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantInboxResponseSchema,
  assistantThreadResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import { createdTaskCap } from "../server/origins.js";
import { createFixture, sessionClient, until } from "./fixtures.js";

const api = "/api/assistant/v1";
const hour = 3_600_000;
const start = Date.parse("2026-12-14T09:00:00Z");

/** A signed-in client on a service whose clock the test drives. */
async function setup(t: TestContext) {
  let now = start;
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  let client = await sessionClient(await f.startWeb());
  const s = {
    f,
    advance: (ms: number) => {
      now += ms;
    },
    async restart() {
      await f.reopen();
      client = await sessionClient(await f.startWeb());
    },
    post: (path: string, body: Record<string, unknown>) =>
      client.post(`${api}${path}`, { commandId: randomUUID(), ...body }),
    get: (path: string) => client.get(`${api}${path}`),
    /** Starts a thread and waits for its turn, left running; returns its id and turn. */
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
    /** The agent in `turn` creates a task; the created task's turn is waited for. */
    async create(turn: number, args: Record<string, unknown>) {
      const turns = f.runtime.turns;
      const result = f.runtime.createTask(turn, args);
      assert.equal(result.success, true, result.text);
      await until(() => f.runtime.turns === turns + 1);
      return { ...s.origin(turns + 1), turn: turns + 1 };
    },
    /** The task and thread the fake runtime's `turn` runs for. */
    origin(turn: number) {
      return f.db
        .prepare(
          "SELECT t.id AS taskId, t.threadId FROM runs r JOIN tasks t ON t.id = r.taskId WHERE r.turnId = ?",
        )
        .get(`fixture-turn-${turn}`) as { taskId: string; threadId: string };
    },
    async readThread(threadId: string) {
      const response = await s.get(`/threads/${threadId}`);
      assert.equal(response.status, 200);
      return assistantThreadResponseSchema.parse(await response.json()).thread;
    },
    count: (table: string) =>
      Number(
        (
          f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
            n: number;
          }
        ).n,
      ),
  };
  return s;
}

const brief = {
  key: "visa",
  title: "Check the visa rules for Japan",
  brief: "Find whether a UK passport holder needs a visa for a 10-day visit.",
};

test("a run's created task starts in a new Inbox thread with its origin, replays to the same task, and refuses a changed one", async (t) => {
  const s = await setup(t);
  const source = await s.thread(
    "Plan the Tokyo trip with the private-itinerary note",
  );
  const sourceRun = s.f.db
    .prepare("SELECT id FROM runs WHERE taskId = ?")
    .get(source.taskId) as { id: string };

  const created = await s.create(source.turn, brief);
  assert.notEqual(created.threadId, source.threadId);
  const rows = () => s.count("task_origins");
  assert.deepEqual(
    {
      ...(s.f.db
        .prepare("SELECT * FROM task_origins WHERE taskId = ?")
        .get(created.taskId) as object),
    },
    {
      taskId: created.taskId,
      runId: sourceRun.id,
      sourceTaskId: source.taskId,
      sourceThreadId: source.threadId,
      watchId: null,
      rootTaskId: source.taskId,
      createdAt: start,
    },
  );

  // A new top-level thread in the Inbox, with one open task and the brief as its request.
  const inbox = assistantInboxResponseSchema.parse(
    await (await s.get("/inbox")).json(),
  ).rows;
  assert.equal(
    inbox.find((r) => r.threadId === created.threadId)?.title,
    brief.title,
  );
  const thread = await s.readThread(created.threadId);
  assert.equal(thread.title, brief.title);
  assert.equal(thread.tasks.length, 1);
  assert.equal(thread.tasks[0]!.status, "running");
  assert.equal(thread.context.links.length, 0);
  assert.equal(thread.messages[0]!.text, `${brief.title}\n\n${brief.brief}`);

  // A replay returns the same task and writes nothing; a changed payload is refused.
  const turns = s.f.runtime.turns;
  const replay = s.f.runtime.createTask(source.turn, brief);
  assert.equal(replay.success, true);
  assert.match(replay.text, new RegExp(created.taskId));
  const changed = s.f.runtime.createTask(source.turn, {
    ...brief,
    brief: "Something else",
  });
  assert.equal(changed.success, false);
  assert.match(changed.text, /different title or brief/);
  assert.equal(rows(), 1);
  assert.equal(s.count("threads"), 2);
  assert.equal(s.f.runtime.turns, turns);

  // The same task's next run, carrying an answer, gets nothing from the created thread.
  assert.equal(
    s.f.runtime.ask(source.turn, { question: "Which week suits you?" }).success,
    true,
  );
  s.f.runtime.reply(source.turn, "Which week suits you?");
  const { decisions } = await s.readThread(source.threadId);
  const answered = s.f.runtime.turns + 1;
  assert.equal(
    (
      await s.post(`/decisions/${decisions[0]!.id}/answer`, {
        expectedRevision: decisions[0]!.revision,
        answers: { answer: { optionIds: [], text: "The second week" } },
      })
    ).status,
    200,
  );
  await until(() => s.f.runtime.turns === answered);
  assert.equal(s.origin(answered).taskId, source.taskId);
  const answeredPrompt = s.f.runtime.prompts[answered - 1]!;
  assert.match(answeredPrompt, /The second week/);
  assert.doesNotMatch(answeredPrompt, /passport|visa rules/i);
  s.f.runtime.reply(answered, "Planned.");

  // The same key from another run is a new call.
  const follow = s.f.runtime.turns + 1;
  assert.equal(
    (
      await s.post(`/threads/${source.threadId}/messages`, {
        text: "Now the hotels",
      })
    ).status,
    201,
  );
  await until(() => s.f.runtime.turns === follow);
  await s.create(follow, brief);
  assert.equal(rows(), 2);

  // Neither side's prompt carries the other's content: no link, no origin text.
  const createdPrompt = s.f.runtime.prompts[created.turn - 1]!;
  assert.match(createdPrompt, /UK passport holder/);
  assert.doesNotMatch(createdPrompt, /private-itinerary|Tokyo trip/);
  const followPrompt = s.f.runtime.prompts[follow - 1]!;
  assert.doesNotMatch(followPrompt, /passport|visa/i);
  for (const prompt of s.f.runtime.prompts)
    assert.doesNotMatch(prompt, new RegExp(created.threadId));
  assert.equal(s.count("context_links"), 0);
});

test("a watch run's created task names the watch it came from", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Track the release");
  s.f.runtime.reply(home.turn, "Tracking.");
  const response = await s.post("/watches", {
    homeThreadId: home.threadId,
    instruction: "Check the release status",
    intervalMinutes: 60,
  });
  assert.equal(response.status, 201);
  const watch = assistantWatchResponseSchema.parse(await response.json()).watch;
  const turn = s.f.runtime.turns + 1;
  s.advance(hour);
  s.f.service.watches.tick();
  await until(() => s.f.runtime.turns === turn);
  const created = await s.create(turn, brief);
  assert.equal(
    (
      s.f.db
        .prepare("SELECT watchId FROM task_origins WHERE taskId = ?")
        .get(created.taskId) as { watchId: string }
    ).watchId,
    watch.id,
  );
});

test(`a root task's ${createdTaskCap + 1}st created task, even a grandchild's, is refused without a write, also after a restart`, async (t) => {
  const s = await setup(t);
  const root = await s.thread("Organise the conference");
  const child = await s.create(root.turn, { ...brief, key: "child" });
  // The grandchild counts under the root.
  const grandchild = await s.create(child.turn, {
    ...brief,
    key: "grandchild",
  });
  assert.equal(
    (
      s.f.db
        .prepare("SELECT rootTaskId FROM task_origins WHERE taskId = ?")
        .get(grandchild.taskId) as { rootTaskId: string }
    ).rootTaskId,
    root.taskId,
  );
  for (let n = 2; n < createdTaskCap; n++)
    assert.equal(
      s.f.runtime.createTask(root.turn, { ...brief, key: `k${n}` }).success,
      true,
    );
  assert.equal(s.count("task_origins"), createdTaskCap);
  const before = {
    threads: s.count("threads"),
    tasks: s.count("tasks"),
    messages: s.count("messages"),
  };
  const refused = s.f.runtime.createTask(grandchild.turn, {
    ...brief,
    key: "one-more",
  });
  assert.equal(refused.success, false);
  assert.match(refused.text, /already started 20 tasks/);
  assert.deepEqual(
    {
      threads: s.count("threads"),
      tasks: s.count("tasks"),
      messages: s.count("messages"),
    },
    before,
  );

  // The count is durable: after a restart, the grandchild's next run is refused too.
  assert.equal(
    s.f.runtime.ask(grandchild.turn, {
      question: "Which city should it be in?",
    }).success,
    true,
  );
  await s.restart();
  const { decisions } = await s.readThread(grandchild.threadId);
  const turn = s.f.runtime.turns + 1;
  assert.equal(
    (
      await s.post(`/decisions/${decisions[0]!.id}/answer`, {
        expectedRevision: decisions[0]!.revision,
        answers: { answer: { optionIds: [], text: "Lisbon" } },
      })
    ).status,
    200,
  );
  await until(() => s.f.runtime.turns === turn);
  assert.equal(s.origin(turn).taskId, grandchild.taskId);
  const after = s.f.runtime.createTask(turn, {
    ...brief,
    key: "after-restart",
  });
  assert.equal(after.success, false);
  assert.equal(s.count("task_origins"), createdTaskCap);
});

test("a created task whose title or brief holds a secret, or breaks the title rules, is refused without a write", async (t) => {
  const s = await setup(t);
  const source = await s.thread("Sort out the server");
  await s.f.secret("vault-7731-alpha");
  const secret = s.f.runtime.createTask(source.turn, {
    ...brief,
    brief: "Rotate vault-7731-alpha",
  });
  assert.equal(secret.success, false);
  assert.match(secret.text, /holds a secret/);
  // A pattern that spans the title and brief is caught in the text stored.
  const spanning = s.f.runtime.createTask(source.turn, {
    key: "rotate",
    title: "Rotate the API token:",
    brief: "Find the owner and ask them.",
  });
  assert.equal(spanning.success, false);
  assert.match(spanning.text, /looks like one/);
  // The key is stored as the message's command id, so it is checked too.
  const keyed = s.f.runtime.createTask(source.turn, {
    ...brief,
    key: "vault-7731-alpha",
  });
  assert.equal(keyed.success, false);
  assert.match(keyed.text, /holds a secret/);
  // While the exclusions can't be prepared, nothing can be checked: try later.
  await s.f.secret("x".repeat(64 * 1024 + 1));
  const unchecked = s.f.runtime.createTask(source.turn, brief);
  assert.equal(unchecked.success, false);
  assert.match(unchecked.text, /can't be checked .* try again later/);
  const titled = s.f.runtime.createTask(source.turn, {
    ...brief,
    title: `Look at ${randomUUID()}`,
  });
  assert.equal(titled.success, false);
  assert.match(titled.text, /UUID/);
  assert.equal(
    s.f.runtime.createTask(source.turn, { key: "k", title: "No brief" })
      .success,
    false,
  );
  assert.equal(s.count("threads"), 1);
  assert.equal(s.count("task_origins"), 0);
});

test("after a restart, the created thread names its origin, the originating run and the watch attempt list it, and withheld titles stay withheld", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Track the release with the vault-7731 key");
  const homeRun = s.f.db
    .prepare("SELECT id, createdAt FROM runs WHERE taskId = ?")
    .get(home.taskId) as { id: string; createdAt: number };
  const fromHome = await s.create(home.turn, {
    ...brief,
    key: "home",
    title: "Write the release notes",
    brief: "Draft them from the changelog with the k-9902 token.",
  });
  s.f.runtime.reply(home.turn, "Tracking.");
  const response = await s.post("/watches", {
    homeThreadId: home.threadId,
    instruction: "Check the release status",
    intervalMinutes: 60,
  });
  const watch = assistantWatchResponseSchema.parse(await response.json()).watch;
  const turn = s.f.runtime.turns + 1;
  s.advance(hour);
  s.f.service.watches.tick();
  await until(() => s.f.runtime.turns === turn);
  const fromWatch = await s.create(turn, brief);
  const watchRun = s.f.db
    .prepare("SELECT id, createdAt FROM runs WHERE turnId = ?")
    .get(`fixture-turn-${turn}`) as { id: string; createdAt: number };

  await s.restart();
  const created = await s.readThread(fromHome.threadId);
  assert.deepEqual(created.tasks[0]!.origin, {
    runId: homeRun.id,
    taskId: home.taskId,
    threadId: home.threadId,
    threadTitle: "Track the release with the vault-7731 key",
    runAt: homeRun.createdAt,
  });
  assert.deepEqual((await s.readThread(fromWatch.threadId)).tasks[0]!.origin, {
    runId: watchRun.id,
    taskId: s.origin(turn).taskId,
    threadId: home.threadId,
    threadTitle: "Track the release with the vault-7731 key",
    watchId: watch.id,
    runAt: watchRun.createdAt,
  });
  const source = await s.readThread(home.threadId);
  assert.deepEqual(source.tasks[0]!.runs[0]!.created, [
    {
      taskId: fromHome.taskId,
      threadId: fromHome.threadId,
      title: "Write the release notes",
    },
  ]);
  assert.equal(source.tasks[0]!.origin, undefined);
  const attempt = (await s.get(`/watches/${watch.id}`)).json();
  assert.deepEqual(
    assistantWatchResponseSchema.parse(await attempt).watch.occurrences[0]!
      .attempts[0]!.created,
    [
      {
        taskId: fromWatch.taskId,
        threadId: fromWatch.threadId,
        title: brief.title,
      },
    ],
  );
  // The created thread's own run lists nothing it didn't create.
  assert.equal(created.tasks[0]!.runs[0]!.created, undefined);

  // Values made private later are redacted from both titles, and none shows while they can't be.
  await s.f.secret("vault-7731", "release notes");
  assert.equal(
    (await s.readThread(fromHome.threadId)).tasks[0]!.origin?.threadTitle,
    "Track the release with the [redacted] key",
  );
  assert.equal(
    (await s.readThread(home.threadId)).tasks[0]!.runs[0]!.created?.[0]?.title,
    "Write the [redacted]",
  );
  await s.f.secret("vault-7731", "x".repeat(64 * 1024 + 1));
  assert.equal(
    (await s.readThread(fromHome.threadId)).tasks[0]!.origin?.threadTitle,
    null,
  );
  assert.equal(
    (await s.readThread(home.threadId)).tasks[0]!.runs[0]!.created?.[0]?.title,
    null,
  );
  assert.equal(
    assistantWatchResponseSchema.parse(
      await (await s.get(`/watches/${watch.id}`)).json(),
    ).watch.occurrences[0]!.attempts[0]!.created?.[0]?.title,
    null,
  );
});

test("a replayed creation never starts a run, even one the created task is owed, and the next check starts a task committed without one", async (t) => {
  const s = await setup(t);
  const runs = (taskId: string) =>
    s.f.db
      .prepare(
        "SELECT id, state, dispatchedAt FROM runs WHERE taskId = ? ORDER BY rowid",
      )
      .all(taskId)
      .map((row) => ({ ...row }));
  const delivered = (taskId: string) =>
    s.f.db
      .prepare("SELECT deliveredRunId FROM questions WHERE taskId = ?")
      .all(taskId)
      .map((row) => ({ ...row }));

  // The created task's answer run fails before dispatch, so its answer is owed again.
  const source = await s.thread("Plan the Tokyo trip");
  const created = await s.create(source.turn, brief);
  assert.equal(
    s.f.runtime.ask(created.turn, { question: "Which week is the visit?" })
      .success,
    true,
  );
  s.f.runtime.reply(created.turn, "Which week?");
  const { decisions } = await s.readThread(created.threadId);
  s.f.runtime.refuseNext = true;
  assert.equal(
    (
      await s.post(`/decisions/${decisions[0]!.id}/answer`, {
        expectedRevision: decisions[0]!.revision,
        answers: { answer: { optionIds: [], text: "The second week" } },
      })
    ).status,
    200,
  );
  await until(() => runs(created.taskId).at(-1)?.state === "failed");
  const before = {
    runs: runs(created.taskId),
    delivered: delivered(created.taskId),
  };
  assert.equal(before.runs.length, 2);
  assert.equal(before.runs[1]!.dispatchedAt, null);
  // Replaying the creation returns the task and writes nothing, so no run carries the answer.
  assert.equal(s.f.runtime.createTask(source.turn, brief).success, true);
  await new Promise((settle) => setTimeout(settle, 50));
  assert.deepEqual(
    { runs: runs(created.taskId), delivered: delivered(created.taskId) },
    before,
  );

  // Committed while no agent is configured, a replay after one is configured writes no run.
  await s.f.configure({});
  const unscheduled = s.f.runtime.createTask(source.turn, {
    ...brief,
    key: "flights",
    title: "Find flights to Tokyo",
  });
  assert.equal(unscheduled.success, true);
  const waiting = s.f.db
    .prepare("SELECT taskId FROM task_origins ORDER BY rowid DESC LIMIT 1")
    .get() as { taskId: string };
  assert.deepEqual(runs(waiting.taskId), []);
  await s.f.configure({ agent: { runtime: "claude" } });
  assert.equal(
    s.f.runtime.createTask(source.turn, {
      ...brief,
      key: "flights",
      title: "Find flights to Tokyo",
    }).success,
    true,
  );
  await new Promise((settle) => setTimeout(settle, 50));
  assert.deepEqual(runs(waiting.taskId), []);

  // The next check runs it without a restart, so a committed task is never stranded.
  s.f.service.runner.sweep();
  await until(() => runs(waiting.taskId).length === 1);
  const { prompt } = s.f.db
    .prepare("SELECT prompt FROM runs WHERE taskId = ?")
    .get(waiting.taskId) as { prompt: string };
  assert.match(prompt, /Find flights to Tokyo/);
});

test("a created task that waited for an agent hands its brief over redacted with the exclusions in force then, or fails before dispatch", async (t) => {
  const s = await setup(t);
  const source = await s.thread("Plan the Tokyo trip");
  await s.f.configure({});
  const commit = (key: string) => {
    assert.equal(
      s.f.runtime.createTask(source.turn, {
        key,
        title: "Book the hotel",
        brief: "Use the booking code vault-7731 for the hotel.",
      }).success,
      true,
    );
    return (
      s.f.db
        .prepare("SELECT taskId FROM task_origins ORDER BY rowid DESC LIMIT 1")
        .get() as { taskId: string }
    ).taskId;
  };
  const stored = (taskId: string) =>
    s.f.db
      .prepare("SELECT prompt, state, dispatchedAt FROM runs WHERE taskId = ?")
      .all(taskId)
      .map((row) => ({ ...row })) as {
      prompt: string;
      state: string;
      dispatchedAt: number | null;
    }[];

  // The code became private after the task was committed, before an agent was configured.
  const redacted = commit("hotel");
  await s.f.configure({
    agent: { runtime: "claude" },
    secrets: { CODE: "vault-7731" },
  });
  s.f.service.runner.sweep();
  await until(() => s.f.runtime.turns === 2);
  const handed = s.f.runtime.prompts[1]!;
  assert.match(handed, /Use the booking code \[redacted\] for the hotel\./);
  assert.doesNotMatch(handed, /vault-7731/);
  assert.equal(stored(redacted)[0]!.prompt, handed);
  // The operator's own first message reaches the agent as written.
  await s.thread("Pay with vault-7731");
  assert.match(s.f.runtime.prompts[2]!, /Pay with vault-7731$/);

  // Exclusions that can't be prepared at handover fail the run before anything is dispatched.
  await s.f.configure({});
  const withheld = commit("hotel-2");
  await s.f.configure({
    agent: { runtime: "claude" },
    secrets: { CODE: "vault-7731", LONG: "x".repeat(64 * 1024 + 1) },
  });
  s.f.service.runner.sweep();
  await until(() => stored(withheld)[0]?.state === "failed");
  assert.equal(stored(withheld)[0]!.dispatchedAt, null);
  assert.equal(s.f.runtime.prompts.length, 3);
});

test("only submitted text is checked, ill-formed text is refused, and a failed write is refused without a write while a failed start waits for recovery", async (t) => {
  const s = await setup(t);
  const source = await s.thread("Plan the Tokyo trip");
  // A secret that is a field's name refuses nothing that doesn't hold it.
  await s.f.secret("title");
  await s.create(source.turn, {
    key: "visa",
    title: "Check the visa rules",
    brief: "Confirm entry requirements.",
  });
  assert.equal(s.count("task_origins"), 1);
  await s.f.secret();
  // A lone surrogate would be stored as U+FFFD, colliding with another key.
  const surrogate = s.f.runtime.createTask(source.turn, {
    ...brief,
    key: "\uD800",
  });
  assert.equal(surrogate.success, false);
  assert.match(surrogate.text, /ill-formed Unicode/);

  // A write that fails is refused, commits nothing and leaves the service running.
  s.f.db.exec(
    "CREATE TEMP TRIGGER fail_origin BEFORE INSERT ON task_origins BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const before = { threads: s.count("threads"), tasks: s.count("tasks") };
  const failed = s.f.runtime.createTask(source.turn, { ...brief, key: "k2" });
  assert.equal(failed.success, false);
  assert.match(failed.text, /couldn't be recorded; try again later/);
  assert.deepEqual(
    { threads: s.count("threads"), tasks: s.count("tasks") },
    before,
  );
  // The service keeps serving: reads and an operator's start still work.
  const inbox = await s.get("/inbox");
  assert.equal(inbox.status, 200);
  assert.ok(
    assistantInboxResponseSchema
      .parse(await inbox.json())
      .rows.some((r) => r.threadId === source.threadId),
  );
  await s.thread("Book a table for Friday");
  s.f.db.exec("DROP TRIGGER fail_origin");
  // Once storage recovers, a new call with a fresh key creates its task.
  await s.create(source.turn, {
    ...brief,
    key: "k2-after",
    title: "Check the rail pass",
  });

  // A start that fails after the commit still reports the task; recovery runs it.
  s.f.db.exec(
    "CREATE TEMP TRIGGER fail_run BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const unstarted = s.f.runtime.createTask(source.turn, {
    ...brief,
    key: "k3",
    title: "Find flights to Tokyo",
  });
  assert.equal(unstarted.success, true);
  const { taskId } = s.f.db
    .prepare("SELECT taskId FROM task_origins ORDER BY rowid DESC LIMIT 1")
    .get() as { taskId: string };
  assert.equal(s.count("task_origins"), 3);
  s.f.db.exec("DROP TRIGGER fail_run");
  await s.restart();
  await until(
    () => !!s.f.db.prepare("SELECT 1 FROM runs WHERE taskId = ?").get(taskId),
  );
});

test("a run's created tasks are listed in call order even when the clock stepped back between them", async (t) => {
  const s = await setup(t);
  const source = await s.thread("Plan the Tokyo trip");
  await s.create(source.turn, { ...brief, key: "first", title: "First task" });
  s.advance(-hour);
  await s.create(source.turn, {
    ...brief,
    key: "second",
    title: "Second task",
  });
  s.advance(-hour);
  await s.create(source.turn, { ...brief, key: "third", title: "Third task" });
  const thread = await s.readThread(source.threadId);
  assert.deepEqual(
    thread.tasks[0]!.runs[0]!.created?.map((c) => c.title),
    ["First task", "Second task", "Third task"],
  );
});
