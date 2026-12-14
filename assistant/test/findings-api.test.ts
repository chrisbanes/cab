import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantInboxResponseSchema,
  assistantThreadResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import { createdTaskCap } from "../server/origins.js";
import {
  createFixture,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const hour = 3_600_000;
const start = Date.parse("2026-12-14T09:00:00Z");

/** Every table filing a finding could write. */
const written = [
  "threads",
  "tasks",
  "messages",
  "runs",
  "questions",
  "task_origins",
  "task_findings",
  "finding_subjects",
  "context_links",
  "watch_context_links",
  "watches",
];

/** A signed-in client on a service whose clock the test drives, with watch-run helpers. */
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
    async readThread(threadId: string) {
      const response = await s.get(`/threads/${threadId}`);
      assert.equal(response.status, 200);
      return assistantThreadResponseSchema.parse(await response.json()).thread;
    },
    async inbox(view?: string) {
      const response = await s.get(`/inbox${view ? `?view=${view}` : ""}`);
      assert.equal(response.status, 200);
      return assistantInboxResponseSchema
        .parse(await response.json())
        .rows.map((r) => r.threadId);
    },
    count: (table: string) =>
      Number(
        (
          f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
            n: number;
          }
        ).n,
      ),
    /** Row counts of every table filing could write. */
    counts: () => Object.fromEntries(written.map((x) => [x, s.count(x)])),
    /** The task and thread the fake runtime's `turn` runs for. */
    origin(turn: number) {
      return f.db
        .prepare(
          "SELECT t.id AS taskId, t.threadId FROM runs r JOIN tasks t ON t.id = r.taskId WHERE r.turnId = ?",
        )
        .get(`fixture-turn-${turn}`) as { taskId: string; threadId: string };
    },
    /** Starts a thread and waits for its turn, left running. */
    async thread(text: string) {
      const turn = f.runtime.turns + 1;
      const response = await s.post("/threads", { text });
      assert.equal(response.status, 201);
      await until(() => f.runtime.turns === turn);
      return { ...s.origin(turn), turn };
    },
    /** Replies and ends the turn, and waits until its task's run has settled. */
    async settle(turn: number, reply = "Done.") {
      f.runtime.reply(turn, reply);
      await untilTaskWorkSettles(f, s.origin(turn).taskId);
    },
    /** A watch, hourly, homed in a new thread whose own turn has settled. */
    async watch(instruction = "Check the mail for anything needing me") {
      const home = await s.thread(`Watch the mail: ${instruction}`);
      await s.settle(home.turn);
      const response = await s.post("/watches", {
        homeThreadId: home.threadId,
        instruction,
        intervalMinutes: 60,
      });
      assert.equal(response.status, 201);
      const { id } = assistantWatchResponseSchema.parse(
        await response.json(),
      ).watch;
      return { watchId: id, homeThreadId: home.threadId };
    },
    /** An hour passes and due watches run; each new occurrence's turn, by watch. */
    async tick(): Promise<Map<string, number>> {
      s.advance(hour);
      f.service.watches.tick();
      const at = now;
      const fresh = () =>
        f.db
          .prepare(
            "SELECT o.watchId, r.turnId FROM watch_occurrences o LEFT JOIN runs r ON r.taskId = o.taskId WHERE o.createdAt = ?",
          )
          .all(at) as { watchId: string; turnId: string | null }[];
      await until(() => fresh().length > 0 && fresh().every((r) => r.turnId));
      return new Map(
        fresh().map((r) => [
          r.watchId,
          Number(r.turnId!.replace("fixture-turn-", "")),
        ]),
      );
    },
    /** One run of the only due watch: its turn. */
    async run(watchId: string) {
      const turn = (await s.tick()).get(watchId);
      assert.ok(turn);
      return turn;
    },
    /** The run in `turn` files a finding; the task it started and that task's turn. */
    async file(turn: number, args: Record<string, unknown>) {
      const turns = f.runtime.turns;
      const result = f.runtime.fileFinding(turn, args);
      assert.equal(result.success, true, result.text);
      await until(() => f.runtime.turns === turns + 1);
      return { ...s.origin(turns + 1), turn: turns + 1, text: result.text };
    },
    /** Moves a task through the API, as the operator does. */
    async move(threadId: string, taskId: string, to: unknown) {
      const { context } = await s.readThread(threadId);
      const response = await s.post(
        `/threads/${threadId}/tasks/${taskId}/move`,
        { revision: context.revision, to },
      );
      assert.equal(response.status, 200);
    },
  };
  return s;
}

const finding = (over: Record<string, unknown> = {}) => ({
  subjects: ["https://insurer.example/policies/H-1001"],
  event: "renewal-notice-2026",
  change: "issued",
  title: "Renew the home insurance",
  brief:
    "The home policy renews on 1 January. Compare the quote with last year.",
  ...over,
});

test("a finding with no match starts a new top-level thread with its watch run's origin, and grants no context", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const occurrence = s.origin(turn);
  const run = s.f.db
    .prepare("SELECT id, createdAt FROM runs WHERE turnId = ?")
    .get(`fixture-turn-${turn}`) as { id: string; createdAt: number };
  const filed = await s.file(turn, finding());
  assert.notEqual(filed.threadId, w.homeThreadId);
  assert.match(filed.text, new RegExp(`in new thread ${filed.threadId}`));

  const thread = await s.readThread(filed.threadId);
  assert.equal(thread.title, "Renew the home insurance");
  assert.equal(thread.tasks.length, 1);
  assert.deepEqual(thread.tasks[0]!.origin, {
    runId: run.id,
    taskId: occurrence.taskId,
    threadId: w.homeThreadId,
    threadTitle: "Watch the mail: Check the mail for anything needing me",
    watchId: w.watchId,
    runAt: run.createdAt,
  });
  assert.ok((await s.inbox()).includes(filed.threadId));
  // No watch is copied and no thread gains context from another.
  assert.equal(s.count("watches"), 1);
  assert.equal(s.count("context_links"), 0);
  assert.equal(s.count("watch_context_links"), 0);
  assert.doesNotMatch(
    s.f.runtime.prompts[filed.turn - 1]!,
    /Check the mail|Watch the mail/,
  );
  // The run that filed it lists it, as it lists a task it created.
  const home = await s.readThread(w.homeThreadId);
  assert.deepEqual(
    home.tasks.find((x) => x.id === occurrence.taskId)?.runs[0]?.created,
    [
      {
        taskId: filed.taskId,
        threadId: filed.threadId,
        title: "Renew the home insurance",
      },
    ],
  );
});

test("a finding moved by the operator teaches cab its subject's thread: the next finding sharing a subject is filed there", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const insurance = await s.thread("Insurance");
  await s.settle(insurance.turn, "Noted.");
  const turn = await s.run(w.watchId);
  const first = await s.file(turn, finding());
  await s.settle(first.turn);
  await s.settle(turn);
  await s.move(first.threadId, first.taskId, { threadId: insurance.threadId });
  const before = await s.readThread(insurance.threadId);

  const next = await s.run(w.watchId);
  const second = await s.file(
    next,
    finding({
      subjects: ["mail:claims-77", "https://insurer.example/policies/H-1001"],
      event: "claim-letter-77",
      title: "Read the claim letter",
    }),
  );
  assert.equal(second.threadId, insurance.threadId);
  assert.match(second.text, /where its subject is filed/);
  const after = await s.readThread(insurance.threadId);
  // The thread's earlier messages stay as they were; the finding's task follows them.
  assert.deepEqual(
    after.messages.slice(0, before.messages.length),
    before.messages,
  );
  const task = after.tasks.find((x) => x.id === second.taskId);
  assert.equal(task?.origin?.watchId, w.watchId);
  assert.equal(task?.origin?.threadId, w.homeThreadId);
  // The thread it was first filed in gains nothing.
  assert.equal((await s.readThread(first.threadId)).tasks.length, 0);
  assert.equal(s.count("context_links"), 0);
});

test("ambiguous subjects never merge, and subjects match only within their own watch", async (t) => {
  const s = await setup(t);
  const mail = await s.watch("Check the mail");
  const bank = await s.watch("Check the bank");
  const runs = await s.tick();
  const mailTurn = runs.get(mail.watchId)!;
  const bankTurn = runs.get(bank.watchId)!;
  const a = await s.file(
    mailTurn,
    finding({ subjects: ["acct:A"], event: "a" }),
  );
  const b = await s.file(
    mailTurn,
    finding({ subjects: ["acct:B"], event: "b" }),
  );
  assert.notEqual(a.threadId, b.threadId);

  // Subjects held by two threads: a new thread, and neither gains a task.
  const both = await s.file(
    mailTurn,
    finding({ subjects: ["acct:A", "acct:B"], event: "both" }),
  );
  assert.ok(![a.threadId, b.threadId].includes(both.threadId));
  assert.equal((await s.readThread(a.threadId)).tasks.length, 1);
  assert.equal((await s.readThread(b.threadId)).tasks.length, 1);

  // The new thread now holds acct:B too, so acct:B alone is ambiguous from here on.
  const bAgain = await s.file(
    mailTurn,
    finding({ subjects: ["acct:B"], event: "b-again" }),
  );
  assert.ok(![a.threadId, b.threadId, both.threadId].includes(bAgain.threadId));
  // A subject repeated in one call, or held twice by one thread, is still one thread.
  const c = await s.file(
    mailTurn,
    finding({ subjects: ["acct:C"], event: "c" }),
  );
  const c2 = await s.file(
    mailTurn,
    finding({ subjects: ["acct:C"], event: "c-2" }),
  );
  assert.equal(c2.threadId, c.threadId);
  const cAgain = await s.file(
    mailTurn,
    finding({ subjects: ["acct:C", "acct:C"], event: "c-3" }),
  );
  assert.equal(cAgain.threadId, c.threadId);

  // The same key from another watch matches nothing of this one's.
  const other = await s.file(
    bankTurn,
    finding({ subjects: ["acct:A"], event: "a" }),
  );
  assert.ok(![a.threadId, b.threadId, both.threadId].includes(other.threadId));
});

test("replaying an event and change from the same or a later run, also after a restart, writes nothing and names where it went", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const filed = await s.file(turn, finding());
  await s.settle(filed.turn);
  const before = s.counts();
  const turns = s.f.runtime.turns;

  // Another title and brief for the same event and change is the same finding.
  const replay = s.f.runtime.fileFinding(
    turn,
    finding({ title: "Renew the policy", brief: "Same notice again." }),
  );
  assert.equal(replay.success, true);
  assert.equal(
    replay.text,
    `This finding was already filed as task ${filed.taskId} in thread ${filed.threadId}; nothing changed.`,
  );
  await s.settle(turn);
  const later = await s.run(w.watchId);
  const afterRun = s.counts();
  assert.equal(s.f.runtime.fileFinding(later, finding()).success, true);
  assert.deepEqual(s.counts(), afterRun);
  await s.settle(later);

  await s.restart();
  const restarted = await s.run(w.watchId);
  const settled = s.counts();
  assert.match(
    s.f.runtime.fileFinding(restarted, finding()).text,
    /already filed/,
  );
  assert.deepEqual(s.counts(), settled);
  // Only the occurrences' own tasks, messages and runs were added since the first filing.
  assert.equal(settled.task_findings, before.task_findings);
  assert.equal(settled.threads, before.threads);
  assert.equal(settled.questions, before.questions);
  assert.equal(s.f.runtime.turns, turns + 2);
});

test("a finding from a task that is not an open watch run, with a secret or ill-formed text, or past the cap, is refused without a write", async (t) => {
  const s = await setup(t);
  const plain = await s.thread("Plan the Tokyo trip");
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const before = s.counts();
  const refusal = (at: number, args: Record<string, unknown>, text: RegExp) => {
    const result = s.f.runtime.fileFinding(at, args);
    assert.equal(result.success, false);
    assert.match(result.text, text);
    assert.deepEqual(s.counts(), before);
  };

  refusal(plain.turn, finding(), /Only a watch's run/);
  await s.f.secret("vault-7731-alpha");
  refusal(
    turn,
    finding({ subjects: ["https://mail.example/m/vault-7731-alpha"] }),
    /holds a secret/,
  );
  refusal(turn, finding({ change: "vault-7731-alpha" }), /holds a secret/);
  refusal(
    turn,
    finding({ subjects: ["https://user:hunter2@mail.example/inbox"] }),
    /looks like one/,
  );
  await s.f.secret("x".repeat(64 * 1024 + 1));
  refusal(turn, finding(), /can't be checked .* try again later/);
  await s.f.secret();
  refusal(turn, finding({ event: "\uD800" }), /ill-formed Unicode/);
  refusal(turn, finding({ subjects: [] }), /subjects/);
  refusal(turn, finding({ title: `Look at ${randomUUID()}` }), /UUID/);

  // A task a watch run created is not a watch run.
  const turns = s.f.runtime.turns;
  assert.equal(
    s.f.runtime.createTask(turn, {
      key: "k",
      title: "Sort the receipts",
      brief: "File them by month.",
    }).success,
    true,
  );
  await until(() => s.f.runtime.turns === turns + 1);
  const created = s.f.runtime.fileFinding(turns + 1, finding());
  assert.equal(created.success, false);
  assert.match(created.text, /Only a watch's run/);

  // The cap counts every task the occurrence started, created or filed.
  for (let n = 1; n < createdTaskCap; n++)
    await s.file(turn, finding({ event: `notice-${n}` }));
  assert.equal(s.count("task_origins"), createdTaskCap);
  const capped = s.counts();
  const over = s.f.runtime.fileFinding(turn, finding({ event: "one-more" }));
  assert.equal(over.success, false);
  assert.match(over.text, /already started 20 tasks/);
  assert.deepEqual(s.counts(), capped);
  // A replay at the cap still answers where it went.
  assert.equal(
    s.f.runtime.fileFinding(turn, finding({ event: "notice-1" })).success,
    true,
  );

  // Once the occurrence is over, its run files nothing.
  await s.settle(turn);
  s.f.service.watches.tick();
  const settled = s.counts();
  assert.notEqual(
    (
      s.f.db
        .prepare("SELECT state FROM tasks WHERE id = ?")
        .get(s.origin(turn).taskId) as { state: string }
    ).state,
    "open",
  );
  const closed = s.f.runtime.fileFinding(turn, finding({ event: "late" }));
  assert.equal(closed.success, false);
  assert.match(closed.text, /no longer open/);
  assert.deepEqual(s.counts(), settled);
});

test("a failed write is refused without a write and the service keeps serving; a finding committed without a run starts at the next recovery", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  s.f.db.exec(
    "CREATE TEMP TRIGGER fail_subject BEFORE INSERT ON finding_subjects BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const before = s.counts();
  const failed = s.f.runtime.fileFinding(turn, finding());
  assert.equal(failed.success, false);
  assert.match(failed.text, /couldn't be recorded; try again later/);
  assert.deepEqual(s.counts(), before);
  assert.ok((await s.inbox()).includes(w.homeThreadId));
  s.f.db.exec("DROP TRIGGER fail_subject");
  await s.file(turn, finding());

  // A start that fails after the commit still reports the finding; recovery runs it.
  s.f.db.exec(
    "CREATE TEMP TRIGGER fail_run BEFORE INSERT ON runs BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const unstarted = s.f.runtime.fileFinding(
    turn,
    finding({ event: "dentist-reminder", subjects: ["mail:dentist"] }),
  );
  assert.equal(unstarted.success, true);
  s.f.db.exec("DROP TRIGGER fail_run");
  const { taskId } = s.f.db
    .prepare("SELECT taskId FROM task_findings ORDER BY rowid DESC LIMIT 1")
    .get() as { taskId: string };
  assert.equal(
    s.f.db.prepare("SELECT 1 FROM runs WHERE taskId = ?").get(taskId),
    undefined,
  );

  // Committed while no agent is configured, it waits for recovery too.
  await s.f.configure({});
  assert.equal(
    s.f.runtime.fileFinding(
      turn,
      finding({ event: "car-tax", subjects: ["mail:car"] }),
    ).success,
    true,
  );
  const waiting = s.f.db
    .prepare("SELECT taskId FROM task_findings ORDER BY rowid DESC LIMIT 1")
    .get() as { taskId: string };
  await s.f.configure({ agent: { runtime: "claude" } });
  await s.restart();
  for (const id of [taskId, waiting.taskId])
    await until(
      () => !!s.f.db.prepare("SELECT 1 FROM runs WHERE taskId = ?").get(id),
    );
});
