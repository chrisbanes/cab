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

  // The same key from another run is a new call.
  s.f.runtime.reply(source.turn, "Planned.");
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
  assert.match(secret.text, /secret/);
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
