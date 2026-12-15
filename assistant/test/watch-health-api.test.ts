import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import {
  assistantThreadResponseSchema,
  assistantWatchListResponseSchema,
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
const hour = 60 * minute;
const day = 24 * hour;

/** A signed-in client on a service whose clock and watch scheduler the test drives. */
async function setup(t: TestContext) {
  let now = Date.parse("2026-12-14T09:00:00Z");
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  const client = await sessionClient(await f.startWeb());
  const s = {
    f,
    get now() {
      return now;
    },
    advance: (ms: number) => {
      now += ms;
    },
    post: (path: string, body: Record<string, unknown>) =>
      client.post(`${api}${path}`, { commandId: randomUUID(), ...body }),
    async watch(id: string) {
      const response = await client.get(`${api}/watches/${id}`);
      assert.equal(response.status, 200);
      return assistantWatchResponseSchema.parse(await response.json()).watch;
    },
    async listed(id: string) {
      const response = await client.get(`${api}/watches`);
      return assistantWatchListResponseSchema
        .parse(await response.json())
        .watches.find((w) => w.id === id)!;
    },
    /** A home thread and an hourly watch in it. */
    async create() {
      const response = await s.post("/threads", { text: "Watch the deploy" });
      const { thread } = assistantThreadResponseSchema.parse(
        await response.json(),
      );
      await until(() => f.runtime.turns === 1);
      f.runtime.reply(1, "Watching.");
      await untilTaskWorkSettles(f, thread.tasks[0]!.id);
      const created = await s.post("/watches", {
        homeThreadId: thread.id,
        instruction: "Check the deploy",
        intervalMinutes: 60,
      });
      assert.equal(created.status, 201);
      return {
        homeThreadId: thread.id,
        watchId: assistantWatchResponseSchema.parse(await created.json()).watch
          .id,
      };
    },
    /** Advances an hour, starts the due occurrence and waits for its turn. */
    async occur(watchId: string) {
      const turn = f.runtime.turns + 1;
      now += hour;
      f.service.watches.tick();
      await until(() => f.runtime.turns === turn);
      const o = (await s.watch(watchId)).occurrences[0]!;
      return { turn, taskId: o.taskId, id: o.id };
    },
    /** An occurrence that settles quiet, its run taking `ms`. */
    async quiet(watchId: string, ms = 0) {
      const o = await s.occur(watchId);
      now += ms;
      f.runtime.reply(o.turn, "All fine.");
      await untilTaskWorkSettles(f, o.taskId);
      return o;
    },
    async failed(watchId: string) {
      const o = await s.occur(watchId);
      f.runtime.complete(o.turn, "failed");
      await untilTaskWorkSettles(f, o.taskId);
      return o;
    },
    /** An occurrence whose run asks a decision and ends its turn; returns the decision too. */
    async asking(watchId: string, homeThreadId: string, ms = 0) {
      const o = await s.occur(watchId);
      now += ms;
      assert.equal(
        f.runtime.ask(o.turn, { question: "Roll back?" }).success,
        true,
      );
      f.runtime.reply(o.turn, "Waiting on you.");
      await untilTaskWorkSettles(f, o.taskId);
      const { thread } = assistantThreadResponseSchema.parse(
        await (await client.get(`${api}/threads/${homeThreadId}`)).json(),
      );
      return {
        ...o,
        decision: thread.decisions.find((d) => d.taskId === o.taskId)!,
      };
    },
    /** Answers the decision and lets its answer's run settle quiet, taking `ms`. */
    async answer(
      o: { taskId: string; decision: { id: string; revision: number } },
      ms = 0,
    ) {
      const turn = f.runtime.turns + 1;
      const answered = await s.post(`/decisions/${o.decision.id}/answer`, {
        expectedRevision: o.decision.revision,
        answers: { answer: { optionIds: [], text: "No" } },
      });
      assert.equal(answered.status, 200);
      await until(() => f.runtime.turns === turn);
      now += ms;
      f.runtime.reply(turn, "Left it.");
      await untilTaskWorkSettles(f, o.taskId);
    },
    /** An occurrence whose run creates a task and settles quiet; returns the created task's turn. */
    async creating(watchId: string) {
      const o = await s.occur(watchId);
      const turn = f.runtime.turns + 1;
      assert.equal(
        f.runtime.createTask(o.turn, {
          key: randomUUID(),
          title: "Investigate the slow deploy",
          brief: "Find why the deploy took an hour.",
        }).success,
        true,
      );
      await until(() => f.runtime.turns === turn);
      f.runtime.reply(o.turn, "Started a task.");
      await untilTaskWorkSettles(f, o.taskId);
      return { ...o, createdTurn: turn };
    },
  };
  return s;
}

test("a watch's health counts outcomes, decisions and run time over 14 and 30 days, including decisions in tasks its runs created", async (t) => {
  const s = await setup(t);
  const { watchId, homeThreadId } = await s.create();

  // Twenty days before the rest: in the 30-day window only, with its decision.
  await s.answer(await s.asking(watchId, homeThreadId, 5 * minute));
  s.advance(20 * day);

  const answered = await s.asking(watchId, homeThreadId, minute);
  await s.answer(answered, 2 * minute);
  await s.failed(watchId);
  const dismissed = await s.asking(watchId, homeThreadId);
  assert.equal(
    (
      await s.post(`/decisions/${dismissed.decision.id}/dismiss`, {
        expectedRevision: dismissed.decision.revision,
      })
    ).status,
    200,
  );
  const snoozed = await s.asking(watchId, homeThreadId);
  assert.equal(
    (
      await s.post(`/decisions/${snoozed.decision.id}/snooze`, {
        until: s.now + day,
      })
    ).status,
    200,
  );
  // A decision raised in a task the watch's run created counts as the watch's.
  const creating = await s.creating(watchId);
  assert.equal(
    s.f.runtime.ask(creating.createdTurn, { question: "Restart the runner?" })
      .success,
    true,
  );
  s.f.runtime.reply(creating.createdTurn, "Waiting on you.");

  // Cancelled before its prompt was handed over.
  let release!: () => void;
  // A failed assertion must not leave the held turn blocking shutdown.
  t.after(() => release?.());
  s.f.runtime.beforeDispatch = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  s.advance(hour);
  s.f.service.watches.tick();
  await until(() => release !== undefined);
  const cancelling = (await s.watch(watchId)).occurrences[0]!;
  assert.equal(
    (
      await s.post(
        `/watches/${watchId}/occurrences/${cancelling.id}/cancel`,
        {},
      )
    ).status,
    200,
  );
  const cancelledAt = s.now;
  s.advance(minute);
  release();
  await untilTaskWorkSettles(s.f, cancelling.taskId);

  const watch = await s.watch(watchId);
  assert.deepEqual(watch.health.lastRun, {
    occurrenceId: cancelling.id,
    outcome: "cancelled",
    at: cancelledAt,
  });
  const decisions = {
    raised: 4,
    answered: 1,
    dismissed: 1,
    snoozed: 1,
    unanswered: 2,
  };
  assert.deepEqual(watch.health.windows, [
    {
      days: 14,
      checks: 6,
      quiet: 3,
      failed: 1,
      cancelled: 1,
      pending: 1,
      decisions,
      runTimeMs: 3 * minute,
    },
    {
      days: 30,
      checks: 7,
      quiet: 4,
      failed: 1,
      cancelled: 1,
      pending: 1,
      decisions: { ...decisions, raised: 5, answered: 2 },
      runTimeMs: 8 * minute,
    },
  ]);
  // Each attempt shows how long it ran; one never handed its prompt has no duration.
  const durations = (id: string) =>
    watch.occurrences
      .find((o) => o.id === id)!
      .attempts.map((a) => a.durationMs);
  assert.deepEqual(durations(answered.id), [minute, 2 * minute]);
  assert.deepEqual(durations(cancelling.id), [null]);
  // The list shows the same health, whatever its occurrence limit.
  assert.deepEqual((await s.listed(watchId)).health, watch.health);
});

test("a watch's quiet streak counts newest quiet runs that raised and created nothing, skipping pending ones, as its last run does", async (t) => {
  const s = await setup(t);
  const { watchId, homeThreadId } = await s.create();
  const health = async () => (await s.watch(watchId)).health;

  // An occurrence still running has no outcome yet.
  const running = await s.occur(watchId);
  assert.deepEqual(await health(), {
    ...(await health()),
    lastRun: null,
    quietStreak: 0,
  });
  s.f.runtime.reply(running.turn, "All fine.");
  await untilTaskWorkSettles(s.f, running.taskId);
  assert.equal((await health()).quietStreak, 1);

  // A failure resets it.
  const failed = await s.failed(watchId);
  assert.deepEqual(await health(), {
    ...(await health()),
    lastRun: { occurrenceId: failed.id, outcome: "failed", at: s.now },
    quietStreak: 0,
  });
  await s.quiet(watchId);
  await s.quiet(watchId);
  assert.equal((await health()).quietStreak, 2);

  // A quiet run that raised a decision resets it, though its outcome is quiet.
  const asked = await s.asking(watchId, homeThreadId);
  await s.answer(asked);
  assert.equal((await health()).lastRun?.outcome, "quiet");
  assert.equal((await health()).quietStreak, 0);
  await s.quiet(watchId);
  assert.equal((await health()).quietStreak, 1);

  // So does a quiet run that created a task.
  await s.creating(watchId);
  assert.equal((await health()).quietStreak, 0);
  const last = await s.quiet(watchId);
  const at = s.now;

  // A newer pending occurrence is skipped.
  await s.occur(watchId);
  assert.deepEqual(await health(), {
    ...(await health()),
    lastRun: { occurrenceId: last.id, outcome: "quiet", at },
    quietStreak: 1,
  });
});

test("a watch run's reported usage is stored when the run ends, done or failed, shown per attempt and summed per window", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  const storedUsage = (taskId: string) =>
    (
      s.f.db.prepare("SELECT usage FROM runs WHERE taskId = ?").get(taskId) as {
        usage: string | null;
      }
    ).usage;

  // Twenty days before the rest: in the 30-day window only. The latest report is the run's.
  const old = await s.occur(watchId);
  s.f.runtime.usage(old.turn, { inputTokens: 1, outputTokens: 1 });
  s.f.runtime.usage(old.turn, {
    inputTokens: 1000,
    outputTokens: 200,
    cachedInputTokens: 600,
    costUsd: 0.5,
  });
  // Nothing is stored before the run ends, so a crash leaves no partial usage.
  assert.equal(storedUsage(old.taskId), null);
  s.f.runtime.reply(old.turn, "All fine.");
  await untilTaskWorkSettles(s.f, old.taskId);
  s.advance(20 * day);

  // A failed run keeps what it reported.
  const failed = await s.occur(watchId);
  s.f.runtime.usage(failed.turn, { inputTokens: 300, outputTokens: 50 });
  s.f.runtime.complete(failed.turn, "failed");
  await untilTaskWorkSettles(s.f, failed.taskId);
  const silent = await s.quiet(watchId);

  const watch = await s.watch(watchId);
  const usageOf = (id: string) =>
    watch.occurrences.find((o) => o.id === id)!.attempts.map((a) => a.usage);
  assert.deepEqual(usageOf(old.id), [
    {
      inputTokens: 1000,
      outputTokens: 200,
      cachedInputTokens: 600,
      costUsd: 0.5,
    },
  ]);
  assert.deepEqual(usageOf(failed.id), [
    { inputTokens: 300, outputTokens: 50 },
  ]);
  assert.deepEqual(usageOf(silent.id), [undefined]);
  // Cache and cost are summed only from the runs that reported them.
  assert.deepEqual(
    watch.health.windows.map((w) => w.usage),
    [
      { inputTokens: 300, outputTokens: 50 },
      {
        inputTokens: 1300,
        outputTokens: 250,
        cachedInputTokens: 600,
        costUsd: 0.5,
      },
    ],
  );
  assert.deepEqual((await s.listed(watchId)).health, watch.health);

  // A stored value that does not parse reads as absent, in the attempt and the windows.
  s.f.db
    .prepare("UPDATE runs SET usage = ? WHERE taskId = ?")
    .run('{"inputTokens":-1,"outputTokens":2}', failed.taskId);
  s.f.db
    .prepare("UPDATE runs SET usage = ? WHERE taskId = ?")
    .run("not json", old.taskId);
  const unreadable = await s.watch(watchId);
  assert.deepEqual(
    unreadable.occurrences
      .filter((o) => o.id === failed.id || o.id === old.id)
      .flatMap((o) => o.attempts.map((a) => a.usage)),
    [undefined, undefined],
  );
  assert.deepEqual(
    unreadable.health.windows.map((w) => w.usage),
    [undefined, undefined],
  );
});

test("a watch run a crash interrupted fails at the next start with no usage", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  const o = await s.occur(watchId);
  s.f.runtime.usage(o.turn, { inputTokens: 10, outputTokens: 2 });
  await s.f.reopen({ recover: false });
  // As a crash leaves it: still running, with nothing recorded at its end.
  s.f.db
    .prepare(
      "UPDATE runs SET state = 'running', finishedAt = NULL, usage = NULL WHERE taskId = ?",
    )
    .run(o.taskId);
  s.f.service.start();
  await untilTaskWorkSettles(s.f, o.taskId);
  assert.deepEqual(
    {
      ...s.f.db
        .prepare("SELECT state, usage FROM runs WHERE taskId = ?")
        .get(o.taskId),
    },
    { state: "failed", usage: null },
  );
});

/** An occurrence whose run reports its check failed, then completes. */
async function reportingFailure(
  s: Awaited<ReturnType<typeof setup>>,
  watchId: string,
  reason = "The deploy API returned 503.",
) {
  const o = await s.occur(watchId);
  assert.equal(s.f.runtime.reportCheckFailed(o.turn, { reason }).success, true);
  s.f.runtime.reply(o.turn, "I could not check the deploy.");
  await untilTaskWorkSettles(s.f, o.taskId);
  return o;
}

test("a watch run that reports its check failed settles failed with its reason, its reply kept, and breaks the quiet streak", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  await s.quiet(watchId);
  assert.equal((await s.watch(watchId)).health.quietStreak, 1);
  const before = (await s.watch(watchId)).health.windows[0]!;

  const o = await reportingFailure(s, watchId);

  const watch = await s.watch(watchId);
  const occurrence = watch.occurrences[0]!;
  assert.equal(occurrence.outcome, "failed");
  assert.equal(occurrence.checkFailure, "The deploy API returned 503.");
  assert.equal(watch.health.lastRun?.outcome, "failed");
  assert.equal(watch.health.quietStreak, 0);
  assert.equal(watch.health.windows[0]!.failed, before.failed + 1);
  assert.equal(watch.health.windows[0]!.quiet, before.quiet);
  assert.equal(
    (
      s.f.db.prepare("SELECT state FROM tasks WHERE id = ?").get(o.taskId) as {
        state: string;
      }
    ).state,
    "done",
  );
  assert.equal(
    (
      s.f.db
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE taskId = ?")
        .get(o.taskId) as { n: number }
    ).n,
    2,
  );
  // The list read shows it too.
  assert.equal(
    (await s.listed(watchId)).occurrences[0]!.checkFailure,
    "The deploy API returned 503.",
  );
});

test("a watch run that completes without a report settles quiet and extends the streak, with no reason shown", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  await s.quiet(watchId);
  await s.quiet(watchId);
  const watch = await s.watch(watchId);
  assert.equal(watch.occurrences[0]!.outcome, "quiet");
  assert.equal("checkFailure" in watch.occurrences[0]!, false);
  assert.equal(watch.health.quietStreak, 2);
});

test("a watch run that files a finding and completes settles quiet, not failed, and resets the streak", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  await s.quiet(watchId);
  const o = await s.occur(watchId);
  const turn = s.f.runtime.turns + 1;
  assert.equal(
    s.f.runtime.fileFinding(o.turn, {
      subjects: ["deploy-1"],
      event: "stuck",
      change: "v1",
      title: "Investigate the stuck deploy",
      brief: "The deploy has been stuck for an hour.",
    }).success,
    true,
  );
  await until(() => s.f.runtime.turns === turn);
  s.f.runtime.reply(o.turn, "Filed it.");
  await untilTaskWorkSettles(s.f, o.taskId);
  const watch = await s.watch(watchId);
  assert.equal(watch.occurrences[0]!.outcome, "quiet");
  assert.equal("checkFailure" in watch.occurrences[0]!, false);
  assert.equal(watch.health.quietStreak, 0);
});

test("a reported check failure survives a restart mid-run: the occurrence fails with its reason, never quiet", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  const o = await s.occur(watchId);
  assert.equal(
    s.f.runtime.reportCheckFailed(o.turn, { reason: "Source timed out." })
      .success,
    true,
  );
  await s.f.reopen({ recover: false });
  // As a crash leaves it: the run still running when the service stopped.
  s.f.db
    .prepare(
      "UPDATE runs SET state = 'running', finishedAt = NULL WHERE taskId = ?",
    )
    .run(o.taskId);
  s.f.service.start();
  await untilTaskWorkSettles(s.f, o.taskId);
  // The web server is gone with the old service, so read the rows: failed run, closed task.
  assert.deepEqual(
    {
      ...s.f.db
        .prepare(
          `SELECT r.state AS run, t.state AS task, o.checkFailure FROM watch_occurrences o
            JOIN tasks t ON t.id = o.taskId JOIN runs r ON r.taskId = t.id WHERE o.taskId = ?`,
        )
        .get(o.taskId),
    },
    { run: "failed", task: "done", checkFailure: "Source timed out." },
  );
});

test("three reported check failures in a row open the watch's gap once and a following quiet run closes it", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();
  await reportingFailure(s, watchId);
  await reportingFailure(s, watchId);
  assert.equal((await s.watch(watchId)).gap, null);
  await reportingFailure(s, watchId);
  const gapped = await s.watch(watchId);
  assert.ok(gapped.gap);
  await reportingFailure(s, watchId);
  assert.equal((await s.watch(watchId)).gap?.since, gapped.gap.since);
  await s.quiet(watchId);
  assert.equal((await s.watch(watchId)).gap, null);
});

test("a check failure report from a non-watch task, a closed task, or with an empty, multi-line, over-long or secret reason is refused, and a repeat keeps the first reason", async (t) => {
  const s = await setup(t);
  const { watchId } = await s.create();

  // A plain thread's task is no watch run.
  const turn = s.f.runtime.turns + 1;
  assert.equal(
    (await s.post("/threads", { text: "Plan the trip" })).status,
    201,
  );
  await until(() => s.f.runtime.turns === turn);
  const plain = s.f.runtime.reportCheckFailed(turn, { reason: "Nope." });
  assert.equal(plain.success, false);
  assert.match(plain.text, /Only a watch's run/);

  const o = await s.occur(watchId);
  const refused = (args: unknown, text: RegExp) => {
    const result = s.f.runtime.reportCheckFailed(o.turn, args);
    assert.equal(result.success, false);
    assert.match(result.text, text);
  };
  refused({ reason: "" }, /reason/);
  refused({ reason: "   " }, /reason/);
  refused({ reason: "one\ntwo" }, /one line/);
  refused({ reason: "x".repeat(201) }, /reason/);
  refused({ reason: "\uD800" }, /ill-formed Unicode/);
  refused({}, /reason/);
  await s.f.secret("vault-7731-alpha");
  refused({ reason: "Login with vault-7731-alpha failed." }, /holds a secret/);
  refused({ reason: "Authorization: Bearer abc123def456" }, /looks like one/);
  await s.f.secret();
  const stored = () =>
    (
      s.f.db
        .prepare("SELECT checkFailure FROM watch_occurrences WHERE taskId = ?")
        .get(o.taskId) as { checkFailure: string | null }
    ).checkFailure;
  assert.equal(stored(), null);

  assert.equal(
    s.f.runtime.reportCheckFailed(o.turn, { reason: "First reason." }).success,
    true,
  );
  assert.equal(
    s.f.runtime.reportCheckFailed(o.turn, { reason: "Second reason." }).success,
    true,
  );
  assert.equal(stored(), "First reason.");

  // Once its task has closed, a late report is refused and changes nothing.
  s.f.runtime.reply(o.turn, "Could not check.");
  await untilTaskWorkSettles(s.f, o.taskId);
  const late = s.f.runtime.reportCheckFailed(o.turn, { reason: "Late." });
  assert.equal(late.success, false);
  assert.match(late.text, /no longer open/);
  assert.equal(stored(), "First reason.");
});

test("a check failure reported before the operator stops the run reads cancelled with no reason and no failure, and none can be reported after the stop", async (t) => {
  const s = await setup(t);
  const { watchId, homeThreadId } = await s.create();
  const stop = (taskId: string) =>
    s.post(`/threads/${homeThreadId}/tasks/${taskId}/stop`, {});

  // A report, then a stop.
  const reported = await s.occur(watchId);
  assert.equal(
    s.f.runtime.reportCheckFailed(reported.turn, { reason: "Source down." })
      .success,
    true,
  );
  assert.equal((await stop(reported.taskId)).status, 200);
  s.f.runtime.reply(reported.turn, "Could not check.");
  await untilTaskWorkSettles(s.f, reported.taskId);
  const watch = await s.watch(watchId);
  assert.equal(watch.occurrences[0]!.outcome, "cancelled");
  assert.equal("checkFailure" in watch.occurrences[0]!, false);
  assert.equal(watch.health.windows[0]!.failed, 0);
  assert.equal(watch.health.windows[0]!.cancelled, 1);

  // A stop, then a report.
  const stopped = await s.occur(watchId);
  assert.equal((await stop(stopped.taskId)).status, 200);
  const late = s.f.runtime.reportCheckFailed(stopped.turn, {
    reason: "Too late.",
  });
  assert.equal(late.success, false);
  assert.match(late.text, /was stopped/);
  s.f.runtime.reply(stopped.turn, "Could not check.");
  await untilTaskWorkSettles(s.f, stopped.taskId);
  assert.equal(
    (
      s.f.db
        .prepare("SELECT checkFailure FROM watch_occurrences WHERE taskId = ?")
        .get(stopped.taskId) as { checkFailure: string | null }
    ).checkFailure,
    null,
  );
  assert.equal((await s.watch(watchId)).health.windows[0]!.failed, 0);
});
