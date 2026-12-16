import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantInboxResponseSchema,
  assistantPushSubscriptionResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import { createdTaskCap } from "../server/origins.js";
import {
  createFixture,
  recordingPush,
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
  const push = recordingPush();
  const f = await createFixture(
    t,
    {
      agent: { runtime: "claude" },
      attention: { vapidSubject: "mailto:operator@example.com" },
    },
    () => now,
    push.transport,
  );
  let client = await sessionClient(await f.startWeb());
  const s = {
    f,
    push,
    now: () => now,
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
    /** The agent in `turn` asks; the decision's id. */
    ask(turn: number, args: Record<string, unknown>) {
      const asked = f.runtime.ask(turn, args);
      assert.equal(asked.success, true, asked.text);
      return /decision ([0-9a-f-]{36})/.exec(asked.text)![1]!;
    },
    async decision(threadId: string, id: string) {
      const found = (await s.readThread(threadId)).decisions.find(
        (d) => d.id === id,
      );
      assert.ok(found);
      return found;
    },
    /** Answers a decision through the API; the response status. */
    async answer(threadId: string, id: string, text = "Yes") {
      const { revision } = await s.decision(threadId, id);
      return (
        await s.post(`/decisions/${id}/answer`, {
          expectedRevision: revision,
          answers: { answer: { optionIds: [], text } },
        })
      ).status;
    },
    /** Every decision id Today lists, snoozed ones included. */
    async today() {
      const today = assistantTodayResponseSchema.parse(
        await (await s.get("/today")).json(),
      );
      return [
        ...today.decisions.map((d) => d.id),
        ...today.snoozed.map((d) => d.decision.id),
      ];
    },
    async subscribe() {
      const response = await client.post(
        `${api}/push/subscriptions`,
        push.subscription(),
      );
      assert.equal(response.status, 200);
      assert.equal(
        assistantPushSubscriptionResponseSchema.parse(await response.json())
          .subscription.active,
        true,
      );
    },
    taskState: (taskId: string) =>
      (
        f.db.prepare("SELECT state FROM tasks WHERE id = ?").get(taskId) as {
          state: string;
        }
      ).state,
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

/** The decision a `follows` names, without what it shows of it. */
const link = (follows?: { decisionId: string; threadId: string }) =>
  follows && { decisionId: follows.decisionId, threadId: follows.threadId };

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

  // The same key from another watch matches nothing of this one's, even one thread's alone.
  const other = await s.file(
    bankTurn,
    finding({ subjects: ["acct:C"], event: "a" }),
  );
  assert.notEqual(other.threadId, c.threadId);
  assert.match(other.text, /in new thread/);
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
  // Even a replay of what it filed.
  const closedReplay = s.f.runtime.fileFinding(
    turn,
    finding({ event: "notice-1" }),
  );
  assert.equal(closedReplay.success, false);
  assert.match(closedReplay.text, /no longer open/);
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

const iso = (at: number) => new Date(at).toISOString();

test("a changed event replaces its earlier version: the open decision is withdrawn and no answer, snooze end or deadline revives it", async (t) => {
  const s = await setup(t);
  await s.subscribe();
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
    // Beyond the next routine check, so it is not at risk while open.
    deadline: iso(s.now() + 6 * hour),
    preparationMinutes: 30,
  });
  // The earlier version's turn still waits on a native question.
  const native = s.f.runtime.native(v1.turn, [
    {
      id: "cover",
      header: "Cover",
      question: "Keep the same cover?",
      isOther: false,
      isSecret: false as const,
      options: [{ label: "Yes", description: "Renew as it is" }],
    },
  ]);
  assert.equal(
    (await s.post(`/decisions/${d1}/snooze`, { until: s.now() + hour })).status,
    200,
  );
  assert.ok((await s.today()).includes(d1));

  const v2 = await s.file(turn, finding({ change: "amended" }));
  assert.equal(v2.threadId, v1.threadId);
  assert.match(v2.text, /replacing this event's earlier version/);
  assert.equal(s.taskState(v1.taskId), "cancelled");
  assert.equal(s.taskState(v2.taskId), "open");
  assert.ok((await native) instanceof Error);
  assert.equal((await s.decision(v1.threadId, d1)).status, "withdrawn");
  assert.ok(!(await s.today()).includes(d1));
  assert.equal(await s.answer(v1.threadId, d1), 409);

  // Past the snooze's end and the deadline, it stays withdrawn and never alerts.
  s.advance(7 * hour);
  await s.f.service.attention.evaluate();
  assert.equal((await s.decision(v1.threadId, d1)).status, "withdrawn");
  assert.ok(!(await s.today()).includes(d1));
  assert.equal(s.push.sent.length, 0);
  assert.equal(s.count("alerts"), 0);
});

test("an answered decision keeps its answers when its event changes; a successor's decisions follow the latest earlier one, and a version asking nothing withdraws without a new decision", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
  });
  s.f.runtime.complete(v1.turn);
  await untilTaskWorkSettles(s.f, v1.taskId);
  const answerTurn = s.f.runtime.turns + 1;
  assert.equal(await s.answer(v1.threadId, d1, "Yes, renew"), 200);
  await until(() => s.f.runtime.turns === answerTurn);
  await s.settle(answerTurn);

  const v2 = await s.file(turn, finding({ change: "amended" }));
  const answered = await s.decision(v1.threadId, d1);
  assert.equal(answered.status, "answered");
  assert.deepEqual(answered.answers, {
    answer: { optionIds: [], text: "Yes, renew" },
  });
  assert.equal(answered.follows, undefined);
  const d2 = s.ask(v2.turn, { question: "Should I accept the amended price?" });
  // It carries the earlier decision as that decision's own read shows it, and the watch it came from.
  const successor = await s.decision(v2.threadId, d2);
  assert.deepEqual(successor.follows, {
    decisionId: d1,
    threadId: v1.threadId,
    status: "answered",
    disposedAt: answered.disposedAt,
    form: answered.form,
    answers: { answer: { optionIds: [], text: "Yes, renew" } },
  });
  assert.deepEqual(successor.watch, {
    id: w.watchId,
    instruction: "Check the mail for anything needing me",
  });

  // A version that asks nothing is a cancellation: d2 is withdrawn, nothing new is asked.
  const v3 = await s.file(turn, finding({ change: "cancelled" }));
  await s.settle(v3.turn, "The insurer withdrew the notice.");
  const thread = await s.readThread(v1.threadId);
  assert.deepEqual(
    [v1, v2, v3].map((v) => s.taskState(v.taskId)),
    ["cancelled", "cancelled", "open"],
  );
  assert.deepEqual(
    thread.decisions.map((d) => [d.id, d.status]),
    [
      [d1, "answered"],
      [d2, "withdrawn"],
    ],
  );
  assert.deepEqual(
    thread.decisions.map((d) => link(d.follows)),
    [undefined, { decisionId: d1, threadId: v1.threadId }],
  );

  // A fourth version's decision follows the nearest earlier one that asked: d2.
  const v4 = await s.file(turn, finding({ change: "reissued" }));
  const d4 = s.ask(v4.turn, {
    question: "Should I renew at the reissued price?",
  });
  const followsWithdrawn = (await s.decision(v4.threadId, d4)).follows;
  assert.deepEqual(link(followsWithdrawn), {
    decisionId: d2,
    threadId: v1.threadId,
  });
  assert.equal(followsWithdrawn?.status, "withdrawn");
  assert.equal(followsWithdrawn?.answers, null);
});

test("an earlier answer and a watch instruction holding a secret are redacted on the decision that follows, and Today still reads", async (t) => {
  const s = await setup(t);
  const w = await s.watch("Check the mail from vault-7731 for anything");
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
  });
  s.f.runtime.complete(v1.turn);
  await untilTaskWorkSettles(s.f, v1.taskId);
  const answerTurn = s.f.runtime.turns + 1;
  assert.equal(await s.answer(v1.threadId, d1, "Renew under vault-7731"), 200);
  await until(() => s.f.runtime.turns === answerTurn);
  await s.settle(answerTurn);
  const v2 = await s.file(turn, finding({ change: "amended" }));
  const d2 = s.ask(v2.turn, { question: "Should I accept the amended price?" });
  const today = async () => {
    const response = await s.get("/today");
    assert.equal(response.status, 200);
    const found = assistantTodayResponseSchema
      .parse(await response.json())
      .decisions.find((d) => d.id === d2);
    assert.ok(found);
    return found;
  };

  // Now a secret: the earlier answer is withheld whole, as its own read withholds it, and the
  // instruction is redacted as the watch read redacts it.
  await s.f.secret("vault-7731");
  const prior = await s.decision(v1.threadId, d1);
  assert.equal(prior.answers, null);
  const shown = await today();
  assert.deepEqual(shown.follows, {
    decisionId: d1,
    threadId: v1.threadId,
    status: "answered",
    disposedAt: prior.disposedAt,
    form: null,
    answers: null,
  });
  const instruction = "Check the mail from [redacted] for anything";
  assert.equal(
    assistantWatchResponseSchema.parse(
      await (await s.get(`/watches/${w.watchId}`)).json(),
    ).watch.instruction,
    instruction,
  );
  assert.deepEqual(shown.watch, { id: w.watchId, instruction });

  // While the exclusions can't be prepared, neither is shown, and the read still succeeds.
  await s.f.secret("x".repeat(64 * 1024 + 1));
  const unchecked = await today();
  assert.equal(unchecked.follows?.form, null);
  assert.equal(unchecked.follows?.answers, null);
  assert.deepEqual(unchecked.watch, { id: w.watchId, instruction: null });
});

test("two events on one subject stay independent, and a changed event follows its earlier version to where the operator moved it", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const security = await s.thread("Account security");
  await s.settle(security.turn, "Noted.");
  const turn = await s.run(w.watchId);
  const subjects = ["acct:bank-main"];
  const a = await s.file(
    turn,
    finding({
      subjects,
      event: "sign-in-london",
      title: "Check the London sign-in",
    }),
  );
  const b = await s.file(
    turn,
    finding({
      subjects,
      event: "sign-in-paris",
      title: "Check the Paris sign-in",
    }),
  );
  assert.equal(b.threadId, a.threadId);
  const da = s.ask(a.turn, { question: "Was the London sign-in you?" });
  const db = s.ask(b.turn, { question: "Was the Paris sign-in you?" });
  s.f.runtime.complete(a.turn);
  s.f.runtime.complete(b.turn);
  await untilTaskWorkSettles(s.f, a.taskId);
  await untilTaskWorkSettles(s.f, b.taskId);
  const answerTurn = s.f.runtime.turns + 1;
  assert.equal(await s.answer(a.threadId, da), 200);
  await until(() => s.f.runtime.turns === answerTurn);
  await s.settle(answerTurn);
  assert.equal((await s.decision(b.threadId, db)).status, "open");

  // The operator moves the Paris sign-in; its new version follows it, and London's is left.
  await s.move(b.threadId, b.taskId, { threadId: security.threadId });
  const b2 = await s.file(
    turn,
    finding({ subjects, event: "sign-in-paris", change: "confirmed" }),
  );
  assert.equal(b2.threadId, security.threadId);
  assert.equal((await s.decision(security.threadId, db)).status, "withdrawn");
  assert.equal((await s.decision(a.threadId, da)).status, "answered");
  assert.equal(s.taskState(a.taskId), "open");
  // The successor's decision names where the moved predecessor is now, not where it was filed.
  const db2 = s.ask(b2.turn, {
    question: "Was the confirmed Paris sign-in you?",
  });
  assert.deepEqual(link((await s.decision(security.threadId, db2)).follows), {
    decisionId: db,
    threadId: security.threadId,
  });
  // Replaying the change files nothing more.
  const before = s.counts();
  assert.match(
    s.f.runtime.fileFinding(
      turn,
      finding({ subjects, event: "sign-in-paris", change: "confirmed" }),
    ).text,
    /already filed/,
  );
  assert.deepEqual(s.counts(), before);
});

test("a changed event across a restart, and its replay after the restart, give the same result", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
  });
  s.f.runtime.complete(v1.turn);
  await untilTaskWorkSettles(s.f, v1.taskId);
  await s.settle(turn);

  await s.restart();
  const next = await s.run(w.watchId);
  const v2 = await s.file(next, finding({ change: "amended" }));
  assert.equal(v2.threadId, v1.threadId);
  assert.equal((await s.decision(v1.threadId, d1)).status, "withdrawn");
  await s.settle(v2.turn);
  await s.settle(next);

  await s.restart();
  const later = await s.run(w.watchId);
  const before = s.counts();
  const replay = s.f.runtime.fileFinding(later, finding({ change: "amended" }));
  assert.equal(
    replay.text,
    `This finding was already filed as task ${v2.taskId} in thread ${v1.threadId}; nothing changed.`,
  );
  // An older change after a newer one is not new either.
  assert.match(s.f.runtime.fileFinding(later, finding()).text, /already filed/);
  assert.deepEqual(s.counts(), before);
  assert.equal(s.taskState(v2.taskId), "open");
  assert.equal((await s.decision(v1.threadId, d1)).status, "withdrawn");
});

test("an archived thread stays archived for quiet, replayed and withdrawing findings, returns once for a finding that asks, and its watch keeps running", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const first = await s.file(turn, finding());
  await s.settle(first.turn);
  // Its turn is left running, so it can still ask once a newer version has replaced it.
  const stale = await s.file(turn, finding({ event: "late-fee" }));
  assert.equal(stale.threadId, first.threadId);
  const archive = async (threadId: string) => {
    s.advance(60_000);
    assert.equal(
      (await s.post(`/threads/${threadId}/archive`, {})).status,
      200,
    );
    s.advance(60_000);
  };
  await archive(first.threadId);
  await archive(w.homeThreadId);
  assert.ok(!(await s.inbox()).includes(first.threadId));

  // A replaced version's still-running turn asks: born withdrawn, it brings nothing back.
  const waived = await s.file(
    turn,
    finding({ event: "late-fee", change: "waived" }),
  );
  await s.settle(waived.turn, "Nothing to do.");
  assert.equal(s.taskState(stale.taskId), "cancelled");
  const late = s.ask(stale.turn, { question: "Should I pay the late fee?" });
  s.f.runtime.complete(stale.turn);
  await untilTaskWorkSettles(s.f, stale.taskId);
  assert.equal((await s.decision(first.threadId, late)).status, "withdrawn");
  assert.ok(!(await s.inbox()).includes(first.threadId));

  // A quiet finding, its replay and a version that asks nothing leave it archived.
  const quiet = await s.file(turn, finding({ event: "statement-q4" }));
  assert.equal(quiet.threadId, first.threadId);
  await s.settle(quiet.turn, "Nothing to do.");
  assert.match(
    s.f.runtime.fileFinding(turn, finding({ event: "statement-q4" })).text,
    /already filed/,
  );
  const withdrawing = await s.file(
    turn,
    finding({ event: "statement-q4", change: "corrected" }),
  );
  await s.settle(withdrawing.turn, "Nothing to do.");
  assert.ok(!(await s.inbox()).includes(first.threadId));
  assert.ok((await s.inbox("archived")).includes(first.threadId));

  // A finding that asks brings it back.
  const asking = await s.file(turn, finding({ event: "price-rise" }));
  const decision = s.ask(asking.turn, {
    question: "Should I accept the higher renewal price?",
  });
  s.f.runtime.complete(asking.turn);
  await untilTaskWorkSettles(s.f, asking.taskId);
  assert.ok((await s.inbox()).includes(first.threadId));
  await s.settle(turn);

  // Archived again, it stays archived, and the decision stays in Today.
  await archive(first.threadId);
  assert.ok(!(await s.inbox()).includes(first.threadId));
  assert.ok((await s.today()).includes(decision));

  // The watch keeps running with its home thread archived; a quiet run leaves both archived.
  const occurrences = s.count("watch_occurrences");
  const next = await s.run(w.watchId);
  assert.equal(s.count("watch_occurrences"), occurrences + 1);
  await s.settle(next, "Nothing new.");
  const inbox = await s.inbox();
  assert.ok(!inbox.includes(first.threadId));
  assert.ok(!inbox.includes(w.homeThreadId));
});

test("a replaced version's late question never becomes the decision its successor replaces", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
  });
  s.advance(1000);
  const v2 = await s.file(turn, finding({ change: "amended" }));
  const d2 = s.ask(v2.turn, { question: "Should I accept the amended price?" });
  s.advance(1000);
  // v1's turn is still running after its task was replaced, and asks again.
  const d3 = s.ask(v1.turn, { question: "Should I pay by card?" });
  assert.equal((await s.decision(v1.threadId, d3)).status, "withdrawn");
  assert.deepEqual(link((await s.decision(v2.threadId, d2)).follows), {
    decisionId: d1,
    threadId: v1.threadId,
  });
});

test("a finding's native question brings an archived thread back only while its turn waits on it", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const first = await s.file(turn, finding());
  await s.settle(first.turn);
  s.advance(60_000);
  assert.equal(
    (await s.post(`/threads/${first.threadId}/archive`, {})).status,
    200,
  );
  s.advance(60_000);
  const asking = await s.file(turn, finding({ event: "direct-debit" }));
  assert.equal(asking.threadId, first.threadId);
  const native = s.f.runtime.native(asking.turn, [
    {
      id: "debit",
      header: "Debit",
      question: "Keep paying by direct debit?",
      isOther: false,
      isSecret: false as const,
      options: [{ label: "Yes", description: "Keep the direct debit" }],
    },
  ]);
  assert.ok((await s.inbox()).includes(first.threadId));

  // The turn ends without an answer: the question is withdrawn and the thread is archived again.
  s.f.runtime.complete(asking.turn);
  await untilTaskWorkSettles(s.f, asking.taskId);
  assert.ok((await native) instanceof Error);
  const { decisions } = await s.readThread(first.threadId);
  assert.deepEqual(
    decisions.map((d) => d.status),
    ["withdrawn"],
  );
  assert.ok(!(await s.inbox()).includes(first.threadId));
  // After a restart, the stored question still counts for nothing.
  await s.restart();
  assert.ok(!(await s.inbox()).includes(first.threadId));
});

test("a replacement whose write fails leaves the earlier version and its decision open, and a retry replaces it", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
  });
  s.f.db.exec(
    "CREATE TEMP TRIGGER fail_subject BEFORE INSERT ON finding_subjects BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const before = s.counts();
  const failed = s.f.runtime.fileFinding(turn, finding({ change: "amended" }));
  assert.equal(failed.success, false);
  assert.match(failed.text, /couldn't be recorded; try again later/);
  assert.deepEqual(s.counts(), before);
  assert.equal(s.taskState(v1.taskId), "open");
  assert.equal((await s.decision(v1.threadId, d1)).status, "open");
  assert.ok((await s.today()).includes(d1));

  s.f.db.exec("DROP TRIGGER fail_subject");
  const v2 = await s.file(turn, finding({ change: "amended" }));
  assert.equal(v2.threadId, v1.threadId);
  assert.equal(s.taskState(v1.taskId), "cancelled");
  assert.equal((await s.decision(v1.threadId, d1)).status, "withdrawn");
});

test("a finding never starts in its watch's home thread, even when a match or its event's earlier version is there", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const d1 = s.ask(v1.turn, {
    question: "Should I renew with the same insurer?",
  });
  s.f.runtime.complete(v1.turn);
  await untilTaskWorkSettles(s.f, v1.taskId);
  // The operator moves it into the watch's home thread.
  await s.move(v1.threadId, v1.taskId, { threadId: w.homeThreadId });

  const matched = await s.file(turn, finding({ event: "claim-letter" }));
  assert.notEqual(matched.threadId, w.homeThreadId);
  assert.match(matched.text, /in new thread/);

  // Placed by subject match, as a new event is: where the other event on its subject went.
  const v2 = await s.file(turn, finding({ change: "amended" }));
  assert.equal(v2.threadId, matched.threadId);
  assert.match(
    v2.text,
    new RegExp(
      `replacing this event's earlier version, in thread ${matched.threadId}`,
    ),
  );
  assert.equal(s.taskState(v1.taskId), "cancelled");
  const d2 = s.ask(v2.turn, { question: "Should I accept the amended price?" });
  assert.deepEqual(link((await s.decision(v2.threadId, d2)).follows), {
    decisionId: d1,
    threadId: w.homeThreadId,
  });
  // The home thread holds no finding task but the one the operator moved there.
  const home = await s.readThread(w.homeThreadId);
  assert.deepEqual(
    home.tasks.filter((x) => x.origin).map((x) => x.id),
    [v1.taskId],
  );
});

test("a finding moved into its watch's home thread neither splits later events sharing its subject nor hides its replacement from the home thread's revision", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  s.f.runtime.complete(v1.turn);
  await untilTaskWorkSettles(s.f, v1.taskId);
  await s.move(v1.threadId, v1.taskId, { threadId: w.homeThreadId });

  // Later events sharing its subject land in one new thread, not one each.
  const first = await s.file(turn, finding({ event: "claim-letter" }));
  const second = await s.file(turn, finding({ event: "inspection-due" }));
  assert.notEqual(first.threadId, w.homeThreadId);
  assert.equal(second.threadId, first.threadId);

  // Replacing the finding in the home thread raises its revision: a request on the old one is refused.
  const home = await s.readThread(w.homeThreadId);
  const stale = home.context.revision;
  const amended = await s.file(turn, finding({ change: "amended" }));
  assert.equal(amended.threadId, first.threadId);
  assert.equal(s.taskState(v1.taskId), "cancelled");
  const refused = await s.post(
    `/threads/${w.homeThreadId}/tasks/${home.tasks[0]!.id}/move`,
    { revision: stale, to: { newThread: true } },
  );
  assert.equal(refused.status, 409);

  // A later event on the subject still joins them.
  const later = await s.file(turn, finding({ event: "premium-paid" }));
  assert.equal(later.threadId, first.threadId);

  // Moving the cancelled finding out still raises the home thread's revision.
  const before = (await s.readThread(w.homeThreadId)).context.revision;
  await s.move(w.homeThreadId, v1.taskId, { newThread: true });
  assert.ok((await s.readThread(w.homeThreadId)).context.revision > before);
});

test("the decision a successor replaces is the predecessor's last asked, even when the clock stepped back", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  s.ask(v1.turn, { question: "Should I renew with the same insurer?" });
  s.advance(-60_000);
  const last = s.ask(v1.turn, { question: "Should I pay annually?" });
  const v2 = await s.file(turn, finding({ change: "amended" }));
  const d2 = s.ask(v2.turn, { question: "Should I accept the amended price?" });
  assert.equal((await s.decision(v2.threadId, d2)).follows?.decisionId, last);
});

test("Today's reading skips a reply a replaced version gives after its replacement", async (t) => {
  const s = await setup(t);
  const w = await s.watch();
  const turn = await s.run(w.watchId);
  const v1 = await s.file(turn, finding());
  const v2 = await s.file(turn, finding({ change: "amended" }));
  s.advance(1000);
  await s.settle(v2.turn, "Renew at the amended price.");
  s.advance(1000);
  // v1's turn was already running, so it finishes and replies after its replacement.
  await s.settle(v1.turn, "Renew at last year's price.");
  const reading = assistantTodayResponseSchema
    .parse(await (await s.get("/today")).json())
    .reading.filter((r) => r.threadId === v1.threadId);
  assert.deepEqual(
    reading.map((r) => r.text),
    ["Renew at the amended price."],
  );
});
