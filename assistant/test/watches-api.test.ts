import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import {
  assistantInboxResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  assistantWatchListResponseSchema,
  assistantWatchResponseSchema,
} from "../server/contracts.js";
import { quotedLink } from "../server/context.js";
import { migrations, openDatabase, schemaVersion } from "../server/db.js";
import { Runner } from "../server/runner.js";
import { parseWatchFile } from "../server/watch-file.js";
import { importWatch, Watches } from "../server/watches.js";
import {
  createFixture,
  runsOf,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const minute = 60_000;
const hour = 60 * minute;
const start = Date.parse("2026-12-14T09:00:00Z");

/** A signed-in client on a service whose clock and watch scheduler the test drives. */
async function setup(t: TestContext) {
  let now = start;
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  let client = await sessionClient(await f.startWeb());
  const s = {
    f,
    get now() {
      return now;
    },
    advance: (ms: number) => {
      now += ms;
    },
    /** Starts every due watch, as the scheduler's timer does. */
    tick: () => f.service.watches.tick(),
    /** Restarts the service; `crashed` edits the stopped database first, as a crash would leave it. */
    async restart(crashed?: () => void) {
      await f.reopen({ recover: !crashed });
      if (crashed) {
        crashed();
        f.service.start();
      }
      client = await sessionClient(await f.startWeb());
    },
    post: (path: string, body: Record<string, unknown>) =>
      client.post(`${api}${path}`, { commandId: randomUUID(), ...body }),
    get: (path: string) => client.get(`${api}${path}`),
    /** Starts a thread whose agent replies, and returns its id. */
    async thread(text: string, reply = `Noted: ${text}`) {
      const turn = f.runtime.turns + 1;
      const response = await s.post("/threads", { text });
      assert.equal(response.status, 201);
      const { thread } = assistantThreadResponseSchema.parse(
        await response.json(),
      );
      await until(() => f.runtime.turns === turn);
      f.runtime.reply(turn, reply);
      await untilTaskWorkSettles(f, thread.tasks[0]!.id);
      return thread.id;
    },
    async create(
      homeThreadId: string,
      intervalMinutes = 60,
      instruction = "Check the release status",
    ) {
      const response = await s.post("/watches", {
        homeThreadId,
        instruction,
        intervalMinutes,
      });
      assert.equal(response.status, 201);
      return assistantWatchResponseSchema.parse(await response.json()).watch;
    },
    async watch(id: string) {
      const response = await s.get(`/watches/${id}`);
      assert.equal(response.status, 200);
      return assistantWatchResponseSchema.parse(await response.json()).watch;
    },
    /** Posts a watch command and returns its status and, when it succeeded, the watch. */
    async command(path: string, body: Record<string, unknown>) {
      const response = await s.post(path, body);
      const json = await response.json();
      return {
        status: response.status,
        watch: response.ok
          ? assistantWatchResponseSchema.parse(json).watch
          : undefined,
        code: response.ok
          ? undefined
          : (json as { error: { code: string } }).error.code,
      };
    },
    async readThread(threadId: string) {
      return assistantThreadResponseSchema.parse(
        await (await s.get(`/threads/${threadId}`)).json(),
      ).thread;
    },
    /** The thread's first decision its task `taskId` asked. */
    async decision(threadId: string, taskId: string) {
      const { decisions } = await s.readThread(threadId);
      return decisions.find((d) => d.taskId === taskId)!;
    },
    async inbox() {
      return assistantInboxResponseSchema.parse(
        await (await s.get("/inbox")).json(),
      ).rows;
    },
    /** Advances one interval, starts the due occurrence and waits for its turn. */
    async occur(watchId: string, ms: number) {
      const turn = f.runtime.turns + 1;
      now += ms;
      s.tick();
      await until(() => f.runtime.turns === turn);
      const watch = await s.watch(watchId);
      return { turn, taskId: watch.occurrences[0]!.taskId };
    },
  };
  return s;
}

const outcomes = (watch: { occurrences: { outcome: string }[] }) =>
  watch.occurrences.map((o) => o.outcome);

/** The JSON line a run's context block quotes for `threadId`, if any. */
function quoted(prompt: string, threadId: string) {
  const line = prompt
    .split("\n")
    .find((l) => l.startsWith(`{"threadId":"${threadId}"`));
  return line === undefined
    ? undefined
    : (JSON.parse(line) as { lifetime?: string });
}

/** Answers a plain decision as it was last read. */
const answer = (
  s: Awaited<ReturnType<typeof setup>>,
  decision: { id: string; revision: number },
) =>
  s.post(`/decisions/${decision.id}/answer`, {
    expectedRevision: decision.revision,
    answers: { answer: { optionIds: [], text: "Yes" } },
  });

const taskState = (s: Awaited<ReturnType<typeof setup>>, taskId: string) =>
  (
    s.f.db.prepare("SELECT state FROM tasks WHERE id = ?").get(taskId) as {
      state: string;
    }
  ).state;

/** Lets any run a tick could have started begin. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Holds a turn just before its prompt is handed over, until released. */
function gate() {
  let arrive = () => {};
  let release = () => {};
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    reached,
    release,
    wait: () => {
      arrive();
      return opened;
    },
  };
}

test("a watch is created by the operator, inspected, edited, paused, resumed and removed, keeping its history", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Track the 2.0 release");
  const commandId = randomUUID();
  const body = {
    commandId,
    homeThreadId: home,
    instruction: "Check the release status",
    intervalMinutes: 60,
  };
  const created = await s.post("/watches", body);
  assert.equal(created.status, 201);
  const watch = assistantWatchResponseSchema.parse(await created.json()).watch;
  assert.equal(watch.createdBy, "operator");
  assert.equal(watch.state, "active");
  assert.equal(watch.daily, null);
  assert.equal(watch.homeThreadTitle, "Track the 2.0 release");
  assert.equal(watch.nextDueAt, start + hour);
  assert.deepEqual(watch.occurrences, []);
  assert.equal(watch.gap, null);

  // A replay returns the same watch; the same key with another request conflicts.
  const replay = await s.post("/watches", body);
  assert.equal(replay.status, 200);
  assert.equal(
    assistantWatchResponseSchema.parse(await replay.json()).watch.id,
    watch.id,
  );
  assert.equal(
    (await s.post("/watches", { ...body, intervalMinutes: 30 })).status,
    409,
  );
  assert.equal(
    (
      await s.post("/watches", {
        ...body,
        commandId: randomUUID(),
        homeThreadId: randomUUID(),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await s.post("/watches", {
        ...body,
        commandId: randomUUID(),
        intervalMinutes: 4,
      })
    ).status,
    400,
  );
  const listed = assistantWatchListResponseSchema.parse(
    await (await s.get("/watches")).json(),
  ).watches;
  assert.deepEqual(
    listed.map((w) => [w.id, w.createdBy]),
    [[watch.id, "operator"]],
  );

  // Nothing runs before its slot; at the slot, one occurrence runs the instruction once.
  s.tick();
  assert.equal(s.f.runtime.turns, 1);
  const first = await s.occur(watch.id, hour);
  s.tick();
  assert.equal((await s.watch(watch.id)).occurrences.length, 1);
  assert.ok(s.f.runtime.prompts[1]!.endsWith("\n\nCheck the release status"));
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["pending"]);
  s.f.runtime.reply(first.turn, "Nothing new.");
  await untilTaskWorkSettles(s.f, first.taskId);
  const quiet = await s.watch(watch.id);
  assert.deepEqual(outcomes(quiet), ["quiet"]);
  assert.equal(quiet.occurrences[0]!.occurrenceAt, start + hour);
  assert.equal(quiet.occurrences[0]!.missedSlots, 0);
  // The occurrence is a task in the home thread, closed once its run finished.
  const thread = assistantThreadResponseSchema.parse(
    await (await s.get(`/threads/${home}`)).json(),
  ).thread;
  assert.deepEqual(
    thread.tasks.map((task) => task.status),
    ["done", "done"],
  );
  assert.equal(thread.tasks[1]!.id, first.taskId);

  // Edits carry the revision read; a stale one conflicts and changes nothing.
  const edited = await s.command(`/watches/${watch.id}`, {
    revision: quiet.revision,
    intervalMinutes: 30,
    instruction: "Check the release and its blockers",
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.watch?.revision, quiet.revision + 1);
  assert.equal(edited.watch?.intervalMinutes, 30);
  assert.equal(edited.watch?.nextDueAt, start + hour + 30 * minute);
  assert.equal(edited.watch?.instruction, "Check the release and its blockers");
  const stale = await s.command(`/watches/${watch.id}`, {
    revision: quiet.revision,
    intervalMinutes: 120,
  });
  assert.deepEqual([stale.status, stale.code], [409, "conflict"]);
  assert.equal((await s.watch(watch.id)).intervalMinutes, 30);

  // Paused, it runs nothing; resumed, it runs at once for the slot it is past.
  const paused = await s.command(`/watches/${watch.id}`, {
    revision: edited.watch!.revision,
    state: "paused",
  });
  assert.equal(paused.watch?.state, "paused");
  assert.equal(paused.watch?.nextDueAt, null);
  s.advance(3 * hour);
  s.tick();
  assert.equal((await s.watch(watch.id)).occurrences.length, 1);
  const resumed = await s.command(`/watches/${watch.id}`, {
    revision: paused.watch!.revision,
    state: "active",
  });
  assert.equal(resumed.watch?.nextDueAt, s.now);
  const second = await s.occur(watch.id, 0);
  assert.ok(
    s.f.runtime.prompts[2]!.endsWith("\n\nCheck the release and its blockers"),
  );
  assert.equal((await s.watch(watch.id)).occurrences[0]!.missedSlots, 0);

  // Removal is final: the pending occurrence is cancelled, nothing runs again, history is kept.
  assert.equal(
    (
      await s.command(`/watches/${watch.id}/remove`, {
        revision: paused.watch!.revision,
      })
    ).status,
    409,
  );
  const removed = await s.command(`/watches/${watch.id}/remove`, {
    revision: resumed.watch!.revision,
  });
  assert.equal(removed.watch?.state, "removed");
  assert.equal(removed.watch?.removedAt, s.now);
  assert.equal(removed.watch?.nextDueAt, null);
  assert.deepEqual(outcomes(removed.watch!), ["cancelled", "quiet"]);
  // A turn already dispatched runs to its end; its result is kept, still cancelled.
  s.f.runtime.reply(second.turn, "Late result.");
  await untilTaskWorkSettles(s.f, second.taskId);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["cancelled", "quiet"]);
  s.advance(5 * hour);
  s.tick();
  assert.equal(s.f.runtime.turns, 3);
  assert.equal(
    (
      await s.command(`/watches/${watch.id}`, {
        revision: removed.watch!.revision,
        state: "active",
      })
    ).status,
    409,
  );
  assert.deepEqual(
    assistantWatchListResponseSchema
      .parse(await (await s.get("/watches")).json())
      .watches.map((w) => [w.state, w.occurrences.length]),
    [["removed", 2]],
  );
});

test("a missed wake-up runs one occurrence for the latest slot, and a restart mid-run starts no duplicate", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the nightly build");
  const watch = await s.create(home, 60);
  // Asleep for five slots: one occurrence, for the latest slot, counting the four skipped.
  const { taskId } = await s.occur(watch.id, 5 * hour + 10 * minute);
  const missed = await s.watch(watch.id);
  assert.equal(missed.occurrences.length, 1);
  assert.equal(missed.occurrences[0]!.occurrenceAt, start + 5 * hour);
  assert.equal(missed.occurrences[0]!.missedSlots, 4);
  assert.equal(missed.nextDueAt, start + 6 * hour);
  assert.equal(missed.gap, null);

  // Stopped mid-run and started again at the same instant: the run failed, the slot ran once.
  await s.restart();
  s.tick();
  const recovered = await s.watch(watch.id);
  assert.deepEqual(outcomes(recovered), ["failed"]);
  assert.equal(recovered.occurrences[0]!.taskId, taskId);
  assert.equal(s.f.runtime.turns, 2);
  const tasks = assistantThreadResponseSchema
    .parse(await (await s.get(`/threads/${home}`)).json())
    .thread.tasks.map((task) => task.status);
  assert.deepEqual(tasks, ["done", "done"]);
  // The next slot is its recovery.
  const next = await s.occur(watch.id, 50 * minute);
  s.f.runtime.reply(next.turn, "All green.");
  await untilTaskWorkSettles(s.f, next.taskId);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["quiet", "failed"]);
});

test("cancelling a pending occurrence fails a run not yet handed its prompt, and only a pending one can be cancelled", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the queue");
  const watch = await s.create(home, 15);
  let release!: () => void;
  s.f.runtime.beforeDispatch = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  s.advance(15 * minute);
  s.tick();
  await until(() => release !== undefined);
  const pending = await s.watch(watch.id);
  const occurrence = pending.occurrences[0]!;
  const cancelled = await s.command(
    `/watches/${watch.id}/occurrences/${occurrence.id}/cancel`,
    {},
  );
  assert.equal(cancelled.status, 200);
  assert.deepEqual(outcomes(cancelled.watch!), ["cancelled"]);
  release();
  await untilTaskWorkSettles(s.f, occurrence.taskId);
  // The prompt was never handed over.
  assert.equal(s.f.runtime.turns, 1);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["cancelled"]);
  const again = await s.command(
    `/watches/${watch.id}/occurrences/${occurrence.id}/cancel`,
    {},
  );
  assert.deepEqual([again.status, again.code], [409, "conflict"]);
  assert.equal(
    (
      await s.command(
        `/watches/${watch.id}/occurrences/${randomUUID()}/cancel`,
        {},
      )
    ).status,
    404,
  );
});

test("a persistent gap returns an archived home thread to the Inbox once, a snooze hides it, and a quiet run clears it for good while failures stay listed", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the deploy");
  await s.thread("Another subject");
  const watch = await s.create(home, 60);
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);
  const visible = async () => (await s.inbox()).map((row) => row.threadId);
  assert.ok(!(await visible()).includes(home));

  const fail = async () => {
    const { turn, taskId } = await s.occur(watch.id, hour);
    s.f.runtime.complete(turn, "failed");
    await untilTaskWorkSettles(s.f, taskId);
  };
  await fail();
  await fail();
  // Two failures are routine: no gap, still archived.
  assert.equal((await s.watch(watch.id)).gap, null);
  assert.ok(!(await visible()).includes(home));
  await fail();
  const gapped = await s.watch(watch.id);
  assert.equal(gapped.gap?.since, s.now);
  const row = (await s.inbox()).find((r) => r.threadId === home);
  assert.deepEqual(row?.watchGap, { watchId: watch.id, since: s.now });
  assert.equal(row?.updatedAt, s.now);
  assert.deepEqual((await s.readThread(home)).watchGap, {
    watchId: watch.id,
    since: s.now,
  });

  // A snooze still hides it; when the snooze ends it is back while the gap holds.
  assert.equal(
    (await s.post(`/threads/${home}/snooze`, { until: s.now + hour })).status,
    200,
  );
  assert.ok(!(await visible()).includes(home));
  assert.equal(
    (await s.post(`/threads/${home}/snooze`, { until: null })).status,
    200,
  );
  assert.ok((await visible()).includes(home));
  // Archiving during the gap keeps it archived, even as failures go on.
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);
  assert.ok(!(await visible()).includes(home));
  await fail();
  assert.equal((await s.watch(watch.id)).gap?.since, gapped.gap?.since);
  assert.ok(!(await visible()).includes(home));

  // A quiet run clears the gap; the thread stays archived and the failures stay listed.
  const { turn, taskId } = await s.occur(watch.id, hour);
  s.f.runtime.reply(turn, "Deploy healthy.");
  await untilTaskWorkSettles(s.f, taskId);
  const cleared = await s.watch(watch.id);
  assert.equal(cleared.gap, null);
  assert.equal("watchGap" in (await s.readThread(home)), false);
  assert.deepEqual(outcomes(cleared), [
    "quiet",
    "failed",
    "failed",
    "failed",
    "failed",
  ]);
  assert.ok(!(await visible()).includes(home));
});

test("occurrences that overrun their interval make a gap, and missed slots alone do not", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the mirror");
  const watch = await s.create(home, 60);
  // A day asleep is one occurrence, not a gap.
  await s.occur(watch.id, 24 * hour);
  assert.equal((await s.watch(watch.id)).gap, null);
  // Three turns that never finish: each is late an interval after it started.
  await s.occur(watch.id, hour);
  await s.occur(watch.id, hour);
  assert.equal((await s.watch(watch.id)).gap, null);
  // The next tick finds the third overrun as it starts a fourth.
  await s.occur(watch.id, hour);
  const late = await s.watch(watch.id);
  assert.equal(late.gap?.since, s.now);
  assert.deepEqual(outcomes(late), [
    "pending",
    "pending",
    "pending",
    "pending",
  ]);
});

test("a watch's quiet runs neither move its home thread's Inbox row nor add Today reading", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the invoices", "Watching the invoices.");
  const before = (await s.inbox()).find((r) => r.threadId === home);
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  s.f.runtime.reply(turn, "No new invoices.");
  await untilTaskWorkSettles(s.f, taskId);
  assert.deepEqual(
    (await s.inbox()).find((r) => r.threadId === home),
    before,
  );
  const today = assistantTodayResponseSchema.parse(
    await (await s.get("/today")).json(),
  );
  assert.deepEqual(
    today.reading.filter((r) => r.threadId === home).map((r) => r.text),
    ["Watching the invoices."],
  );
});

test("a watch run gets its home thread, the wiki status, the home thread's kept links and its own links, never a request link or another watch's", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch supplier prices");
  const kept = await s.thread("Household budget");
  const requested = await s.thread("Holiday plans");
  const own = await s.thread("Price sources");
  const others = await s.thread("Other watch notes");
  // The home thread's own links: one kept for the thread, one for its open request.
  const homeLinks: Record<string, string> = {};
  for (const [threadId, lifetime] of [
    [kept, "thread"],
    [requested, "request"],
  ] as const) {
    const response = await s.post(`/threads/${home}/context-links`, {
      threadId,
      lifetime,
    });
    assert.equal(response.status, 201);
    const { thread } = assistantThreadResponseSchema.parse(
      await response.json(),
    );
    homeLinks[lifetime] = thread.context.links.find(
      (l) => l.threadId === threadId,
    )!.id;
  }
  const watch = await s.create(home, 60, "Check supplier prices");
  const other = await s.create(home, 600, "Check other things");
  const linked = await s.command(`/watches/${watch.id}/context-links`, {
    threadId: own,
  });
  assert.equal(linked.status, 201);
  const [link] = linked.watch!.context.links;
  assert.deepEqual(
    [link?.threadId, link?.title, link?.usable],
    [own, "Price sources", true],
  );
  assert.deepEqual(
    linked.watch!.context.inherited.map((l) => [l.threadId, l.excluded]),
    [[kept, false]],
  );
  assert.equal(
    (
      await s.command(`/watches/${other.id}/context-links`, {
        threadId: others,
      })
    ).status,
    201,
  );
  assert.equal(
    (await s.command(`/watches/${watch.id}/context-links`, { threadId: home }))
      .status,
    400,
  );

  const first = await s.occur(watch.id, hour);
  const prompt = s.f.runtime.prompts[first.turn - 1]!;
  assert.match(prompt, /^<cab-context>\nWiki: none\./);
  assert.ok(quoted(prompt, home), "the home thread is quoted");
  assert.equal(quoted(prompt, home)?.lifetime, undefined);
  assert.equal(quoted(prompt, kept)?.lifetime, "thread");
  assert.equal(quoted(prompt, own)?.lifetime, "watch");
  assert.equal(quoted(prompt, requested), undefined);
  assert.equal(quoted(prompt, others), undefined);
  s.f.runtime.reply(first.turn, "Prices unchanged.");
  await untilTaskWorkSettles(s.f, first.taskId);

  // Revoked for this watch only: its next run lacks it; the thread and the other watch keep it.
  const keptPath = `/watches/${watch.id}/thread-links/${homeLinks.thread}`;
  const excluded = await s.command(`${keptPath}/revoke`, {});
  assert.equal(excluded.status, 200);
  assert.deepEqual(
    excluded.watch!.context.inherited.map((l) => [l.threadId, l.excluded]),
    [[kept, true]],
  );
  assert.equal(
    (
      await s.command(
        `/watches/${other.id}/thread-links/${homeLinks.request}/revoke`,
        {},
      )
    ).status,
    404,
  );
  const second = await s.occur(watch.id, hour);
  const next = s.f.runtime.prompts[second.turn - 1]!;
  assert.equal(quoted(next, kept), undefined);
  assert.equal(quoted(next, own)?.lifetime, "watch");
  s.f.runtime.reply(second.turn, "Prices unchanged.");
  await untilTaskWorkSettles(s.f, second.taskId);
  // The other watch runs once now, then pauses, so only this watch runs below.
  s.f.db
    .prepare("UPDATE watches SET nextDueAt = ? WHERE id = ?")
    .run(s.now, other.id);
  const otherRun = await s.occur(other.id, 0);
  const otherPrompt = s.f.runtime.prompts[otherRun.turn - 1]!;
  assert.equal(quoted(otherPrompt, kept)?.lifetime, "thread");
  assert.equal(quoted(otherPrompt, others)?.lifetime, "watch");
  assert.equal(quoted(otherPrompt, own), undefined);
  s.f.runtime.reply(otherRun.turn, "Other things fine.");
  await untilTaskWorkSettles(s.f, otherRun.taskId);
  assert.equal(
    (
      await s.command(`/watches/${other.id}`, {
        revision: (await s.watch(other.id)).revision,
        state: "paused",
      })
    ).status,
    200,
  );
  const turn = s.f.runtime.turns + 1;
  assert.equal(
    (await s.post(`/threads/${home}/messages`, { text: "Any news?" })).status,
    201,
  );
  await until(() => s.f.runtime.turns === turn);
  assert.equal(
    quoted(s.f.runtime.prompts[turn - 1]!, kept)?.lifetime,
    "thread",
  );
  s.f.runtime.reply(turn, "None.");
  await until(
    () =>
      !s.f.db
        .prepare("SELECT 1 FROM runs WHERE state IN ('queued','running')")
        .get(),
  );

  // Restored, it reaches this watch's runs again; once the thread revokes it, no watch gets it.
  const restored = await s.command(`${keptPath}/restore`, {});
  assert.deepEqual(
    restored.watch!.context.inherited.map((l) => [l.threadId, l.excluded]),
    [[kept, false]],
  );
  const third = await s.occur(watch.id, 8 * hour);
  assert.equal(
    quoted(s.f.runtime.prompts[third.turn - 1]!, kept)?.lifetime,
    "thread",
  );
  s.f.runtime.reply(third.turn, "Prices unchanged.");
  await untilTaskWorkSettles(s.f, third.taskId);
  assert.equal(
    (
      await s.post(
        `/threads/${home}/context-links/${homeLinks.thread}/revoke`,
        {},
      )
    ).status,
    200,
  );
  assert.equal((await s.command(`${keptPath}/revoke`, {})).code, "conflict");
  const fourth = await s.occur(watch.id, hour);
  const last = s.f.runtime.prompts[fourth.turn - 1]!;
  assert.equal(quoted(last, kept), undefined);
  assert.deepEqual((await s.watch(watch.id)).context.inherited, []);
  s.f.runtime.reply(fourth.turn, "Prices unchanged.");
  await untilTaskWorkSettles(s.f, fourth.taskId);

  // Revoked, the watch's own link is gone from the next run, and from the watch's read.
  const revoked = await s.command(
    `/watches/${watch.id}/context-links/${link!.id}/revoke`,
    {},
  );
  assert.deepEqual(revoked.watch?.context.links, []);
  const fifth = await s.occur(watch.id, hour);
  const after = s.f.runtime.prompts[fifth.turn - 1]!;
  assert.equal(quoted(after, own), undefined);
  assert.match(after, /Threads: only this request's own thread is available/);
});
test("a database from before watches gains them on open, keeping what it held", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-watch-migration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "assistant.sqlite");
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, 3)) old.exec(migration);
  old.exec(`INSERT INTO threads (id, title, createdAt) VALUES ('${randomUUID()}', 'Kept', 1);
    PRAGMA user_version = 3;`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(
    (db.prepare("PRAGMA user_version").get() as { user_version: number })
      .user_version,
    schemaVersion,
  );
  assert.deepEqual(
    db
      .prepare("SELECT title FROM threads")
      .all()
      .map((r) => r.title),
    ["Kept"],
  );
  assert.deepEqual(db.prepare("SELECT * FROM watches").all(), []);
});

test("an interval watch from before daily schedules migrates unchanged and stays an interval watch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-watch-migration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "assistant.sqlite");
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, schemaVersion - 1))
    old.exec(migration);
  const thread = randomUUID(),
    watch = randomUUID();
  old.exec(`INSERT INTO threads (id, title, createdAt) VALUES ('${thread}', 'Home', 1);
    INSERT INTO watches (id, homeThreadId, instruction, intervalMinutes, state, createdBy, revision, nextDueAt, createdAt, removedAt, gapSince)
      VALUES ('${watch}', '${thread}', 'Check', 60, 'active', 'operator', 1, ${start + hour}, ${start}, NULL, NULL);
    PRAGMA user_version = ${schemaVersion - 1};`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.deepEqual(
    {
      ...db
        .prepare(
          "SELECT intervalMinutes, nextDueAt, dailyTime, timeZone FROM watches WHERE id = ?",
        )
        .get(watch),
    },
    {
      intervalMinutes: 60,
      nextDueAt: start + hour,
      dailyTime: null,
      timeZone: null,
    },
  );
  // A daily time and its zone are stored together or not at all.
  assert.throws(
    () =>
      db
        .prepare("UPDATE watches SET dailyTime = '09:00' WHERE id = ?")
        .run(watch),
    /CHECK constraint failed/,
  );
});

test("a watch runs on an interval or daily at a local time, never both, and a refusal names the field", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Morning digest");
  const refused = async (path: string, body: Record<string, unknown>) => {
    const response = await s.post(path, body);
    const json = (await response.json()) as {
      error: { code: string; fieldPaths?: string[] };
    };
    return [response.status, json.error.code, json.error.fieldPaths];
  };
  const base = { homeThreadId: home, instruction: "Summarise the news" };
  const daily = { time: "09:00", timeZone: "Europe/London" };
  assert.deepEqual(await refused("/watches", base), [
    400,
    "invalid-input",
    ["intervalMinutes"],
  ]);
  assert.deepEqual(
    await refused("/watches", { ...base, intervalMinutes: 60, daily }),
    [400, "invalid-input", ["intervalMinutes", "daily"]],
  );
  for (const time of ["9:00", "24:00", "09:60", "09:00:00"])
    assert.deepEqual(
      await refused("/watches", { ...base, daily: { ...daily, time } }),
      [400, "invalid-input", ["daily.time"]],
    );
  assert.deepEqual(
    await refused("/watches", {
      ...base,
      daily: { ...daily, timeZone: "Europe/Atlantis" },
    }),
    [400, "invalid-input", ["daily.timeZone"]],
  );
  // Intl takes a numeric offset too, but it is no time zone.
  for (const timeZone of ["+01:00", "-05:00", "\u221201:00"])
    assert.deepEqual(
      await refused("/watches", { ...base, daily: { ...daily, timeZone } }),
      [400, "invalid-input", ["daily.timeZone"]],
    );
  for (const timeZone of ["UTC", "Etc/GMT+1", "Asia/Calcutta"])
    assert.equal(
      (await s.command("/watches", { ...base, daily: { ...daily, timeZone } }))
        .status,
      201,
    );
  assert.deepEqual(
    await refused("/watches", { ...base, daily: { time: "09:00" } }),
    [400, "invalid-input", ["daily.timeZone"]],
  );

  // The zone is kept as Intl names it; a daily watch's interval is its one-day overrun bound.
  const created = await s.command("/watches", {
    ...base,
    daily: { time: "09:00", timeZone: "europe/london" },
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.watch?.daily, daily);
  assert.equal(created.watch?.intervalMinutes, 1440);
  const listed = assistantWatchListResponseSchema.parse(
    await (await s.get("/watches")).json(),
  ).watches;
  assert.deepEqual(listed[0]?.daily, daily);

  const id = created.watch!.id;
  assert.deepEqual(
    await refused(`/watches/${id}`, {
      revision: created.watch!.revision,
      intervalMinutes: 60,
      daily,
    }),
    [400, "invalid-input", ["intervalMinutes", "daily"]],
  );
  assert.deepEqual(
    await refused(`/watches/${id}`, {
      revision: created.watch!.revision,
      daily: { ...daily, time: "nine" },
    }),
    [400, "invalid-input", ["daily.time"]],
  );
  assert.deepEqual(
    await refused(`/watches/${id}`, {
      revision: created.watch!.revision,
      daily: { ...daily, timeZone: "+01:00" },
    }),
    [400, "invalid-input", ["daily.timeZone"]],
  );
  // Sending an interval makes it an interval watch; sending a daily time makes it daily again.
  const interval = await s.command(`/watches/${id}`, {
    revision: created.watch!.revision,
    intervalMinutes: 1440,
  });
  assert.deepEqual(
    [interval.watch?.daily, interval.watch?.intervalMinutes],
    [null, 1440],
  );
  const again = await s.command(`/watches/${id}`, {
    revision: interval.watch!.revision,
    daily: { time: "18:30", timeZone: "Asia/Tokyo" },
  });
  assert.deepEqual(again.watch?.daily, {
    time: "18:30",
    timeZone: "Asia/Tokyo",
  });
  assert.equal(again.watch?.intervalMinutes, 1440);
});

const seat = [
  {
    id: "seat",
    header: "Seat",
    question: "Window or aisle?",
    isOther: false,
    isSecret: false as const,
    options: [{ label: "Window", description: "Sit by the window" }],
  },
];

test("a run interrupted by a crash fails at the next start, and its slot is never run again", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the backups");
  const watch = await s.create(home, 60);
  const { taskId } = await s.occur(watch.id, hour);
  const run = runsOf(s.f, taskId)[0]!;
  // The process died mid-turn: its run and task are left as they were in flight.
  await s.restart(() => {
    s.f.db
      .prepare(
        "UPDATE runs SET state = 'running', finishedAt = NULL WHERE id = ?",
      )
      .run(run);
    s.f.db.prepare("UPDATE tasks SET state = 'open' WHERE id = ?").run(taskId);
  });
  s.tick();
  const recovered = await s.watch(watch.id);
  assert.deepEqual(outcomes(recovered), ["failed"]);
  assert.equal(
    (
      s.f.db.prepare("SELECT state FROM runs WHERE id = ?").get(run) as {
        state: string;
      }
    ).state,
    "failed",
  );
  assert.equal(s.f.runtime.turns, 2);
});

test("cancelling an occurrence releases only its own native question, and its turn can ask no new one", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the seat map");
  const watch = await s.create(home, 60);
  const first = await s.occur(watch.id, hour);
  const second = await s.occur(watch.id, hour);
  const asked = s.f.runtime.native(first.turn, seat);
  let otherSettled = false;
  void s.f.runtime.native(second.turn, seat).then(() => {
    otherSettled = true;
  });
  await until(
    () =>
      Number(
        (
          s.f.db
            .prepare(
              "SELECT count(*) AS n FROM questions WHERE kind = 'native'",
            )
            .get() as { n: number }
        ).n,
      ) === 2,
  );
  const occurrence = (await s.watch(watch.id)).occurrences.find(
    (o) => o.taskId === first.taskId,
  )!;
  assert.equal(
    (
      await s.command(
        `/watches/${watch.id}/occurrences/${occurrence.id}/cancel`,
        {},
      )
    ).status,
    200,
  );
  assert.ok((await asked) instanceof Error);
  assert.ok(
    (await s.f.runtime.native(first.turn, seat, randomUUID())) instanceof Error,
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(otherSettled, false);
  assert.deepEqual(
    (
      s.f.db
        .prepare("SELECT t.state FROM tasks t WHERE t.id = ?")
        .get(second.taskId) as { state: string }
    ).state,
    "open",
  );
});

test("dismissing a watch run's last open decision settles it as quiet", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the invoices");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(
    s.f.runtime.ask(turn, { question: "Pay invoice 12?" }).success,
    true,
  );
  s.f.runtime.reply(turn, "Waiting on you.");
  await untilTaskWorkSettles(s.f, taskId);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["pending"]);
  const [decision] = assistantThreadResponseSchema
    .parse(await (await s.get(`/threads/${home}`)).json())
    .thread.decisions.filter((d) => d.taskId === taskId);
  const dismissed = await s.post(`/decisions/${decision!.id}/dismiss`, {
    expectedRevision: decision!.revision,
  });
  assert.equal(dismissed.status, 200);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["quiet"]);
});

test("a watch run's expired decision no longer holds it open: the next tick after its expiry settles it", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the invoices");
  const watch = await s.create(home, 1440);
  const { turn, taskId } = await s.occur(watch.id, 1440 * minute);
  const asked = s.f.runtime.ask(turn, {
    question: "Pay invoice 12?",
    expiresAt: new Date(s.now + 30 * minute).toISOString(),
  });
  assert.equal(asked.success, true, asked.text);
  s.f.runtime.reply(turn, "Waiting on you.");
  await untilTaskWorkSettles(s.f, taskId);
  // Before its expiry, the open decision keeps the run open.
  s.advance(30 * minute - 1);
  s.tick();
  assert.equal(taskState(s, taskId), "open");
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["pending"]);
  s.advance(1);
  s.tick();
  assert.equal(taskState(s, taskId), "done");
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["quiet"]);
  assert.equal((await s.decision(home, taskId)).status, "withdrawn");
});

test("a gap's start holds while the gap does: cancelling an overrun occurrence or changing the interval never moves it", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the mirrors");
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);
  const watch = await s.create(home, 60);
  // Four turns that never finish: the third overruns as the fourth starts.
  for (let i = 0; i < 4; i++) await s.occur(watch.id, hour);
  const gapped = await s.watch(watch.id);
  assert.equal(gapped.gap?.since, s.now);
  const visible = async () => (await s.inbox()).map((row) => row.threadId);
  assert.ok((await visible()).includes(home));
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);
  assert.ok(!(await visible()).includes(home));

  s.advance(30 * minute);
  const oldest = gapped.occurrences.at(-1)!;
  assert.equal(
    (
      await s.command(
        `/watches/${watch.id}/occurrences/${oldest.id}/cancel`,
        {},
      )
    ).status,
    200,
  );
  assert.equal((await s.watch(watch.id)).gap?.since, gapped.gap?.since);
  const edited = await s.command(`/watches/${watch.id}`, {
    revision: gapped.revision,
    intervalMinutes: 600,
  });
  assert.equal(edited.watch?.gap?.since, gapped.gap?.since);
  assert.ok(!(await visible()).includes(home));

  // Paused, the gap is unshown; it survives a restart and resuming shows it unmoved.
  const paused = await s.command(`/watches/${watch.id}`, {
    revision: edited.watch!.revision,
    state: "paused",
  });
  assert.equal(paused.watch?.gap, null);
  assert.equal(
    (await s.inbox()).find((r) => r.threadId === home)?.watchGap,
    undefined,
  );
  await s.restart();
  s.advance(minute);
  const resumed = await s.command(`/watches/${watch.id}`, {
    revision: paused.watch!.revision,
    state: "active",
  });
  assert.equal(resumed.watch?.gap?.since, gapped.gap?.since);
  assert.ok(!(await visible()).includes(home));
});

test("a request link never binds to a watch occurrence's task, which the thread names", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the roadmap");
  const other = await s.thread("Quarterly goals");
  const watch = await s.create(home, 60);
  const { taskId } = await s.occur(watch.id, hour);
  const thread = assistantThreadResponseSchema.parse(
    await (await s.get(`/threads/${home}`)).json(),
  ).thread;
  assert.deepEqual(
    thread.tasks.map((task) => task.watchId),
    [undefined, watch.id],
  );
  assert.equal(
    (
      await s.post(`/threads/${home}/context-links`, {
        threadId: other,
        lifetime: "request",
        taskId,
      })
    ).status,
    409,
  );
  const linked = assistantThreadResponseSchema.parse(
    await (
      await s.post(`/threads/${home}/context-links`, {
        threadId: other,
        lifetime: "request",
      })
    ).json(),
  ).thread;
  assert.deepEqual(
    linked.context.links.map((link) => link.taskId),
    [thread.tasks[0]!.id],
  );
});

test("pausing cancels an occurrence whose run never started, so a restart starts none", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the forum");
  await s.f.configure({});
  const watch = await s.create(home, 60);
  s.advance(hour);
  s.tick();
  const waiting = await s.watch(watch.id);
  assert.deepEqual(outcomes(waiting), ["pending"]);
  const paused = await s.command(`/watches/${watch.id}`, {
    revision: waiting.revision,
    state: "paused",
  });
  assert.deepEqual(outcomes(paused.watch!), ["cancelled"]);
  await s.f.configure({ agent: { runtime: "claude" } });
  await s.restart();
  assert.equal(s.f.runtime.turns, 1);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["cancelled"]);
});

test("pausing cancels an occurrence whose run started but was never handed its prompt, which then never reaches the agent", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the mailing list");
  const watch = await s.create(home, 60);
  const held = gate();
  s.f.runtime.beforeDispatch = held.wait;
  s.advance(hour);
  s.tick();
  await held.reached;
  const waiting = await s.watch(watch.id);
  assert.deepEqual(outcomes(waiting), ["pending"]);
  const paused = await s.command(`/watches/${watch.id}`, {
    revision: waiting.revision,
    state: "paused",
  });
  assert.deepEqual(outcomes(paused.watch!), ["cancelled"]);
  held.release();
  await untilTaskWorkSettles(s.f, waiting.occurrences[0]!.taskId);
  assert.equal(s.f.runtime.turns, 1);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["cancelled"]);
});

test("a decision a watch run asks names its watch, with the instruction as the watch read shows it", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the certificates");
  const watch = await s.create(home, 60, "Renew what vault-7731 signed");
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(s.f.runtime.ask(turn, { question: "Renew now?" }).success, true);
  assert.deepEqual((await s.decision(home, taskId)).watch, {
    id: watch.id,
    instruction: "Renew what vault-7731 signed",
  });
  await s.f.secret("vault-7731");
  assert.equal(
    (await s.watch(watch.id)).instruction,
    "Renew what [redacted] signed",
  );
  assert.deepEqual((await s.decision(home, taskId)).watch, {
    id: watch.id,
    instruction: "Renew what [redacted] signed",
  });
  // A decision a task outside any watch asks names none.
  const turns = s.f.runtime.turns;
  const started = await s.post("/threads", { text: "Plan the renewal" });
  assert.equal(started.status, 201);
  const { thread } = assistantThreadResponseSchema.parse(await started.json());
  await until(() => s.f.runtime.turns === turns + 1);
  assert.equal(
    s.f.runtime.ask(turns + 1, { question: "List them all?" }).success,
    true,
  );
  assert.equal(
    (await s.decision(thread.id, thread.tasks[0]!.id)).watch,
    undefined,
  );
});

test("a failed occurrence closes at once: its decisions are withdrawn, an answer owed it never runs, and removal leaves it failed", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the certificates");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(s.f.runtime.ask(turn, { question: "Renew now?" }).success, true);
  assert.equal(
    s.f.runtime.ask(turn, { question: "Which certificate first?" }).success,
    true,
  );
  // One is answered while the turn runs: owed to the agent, but no agent can take it now.
  const owed = await s.decision(home, taskId);
  assert.equal((await answer(s, owed)).status, 200);
  await s.f.configure({});
  s.f.runtime.complete(turn, "failed");
  await untilTaskWorkSettles(s.f, taskId);
  const failed = await s.watch(watch.id);
  assert.deepEqual(outcomes(failed), ["failed"]);
  assert.equal(taskState(s, taskId), "done");
  const [open] = (await s.readThread(home)).decisions.filter(
    (d) => d.taskId === taskId && d.id !== owed.id,
  );
  assert.equal(open?.status, "withdrawn");
  assert.equal((await answer(s, open!)).status, 409);
  const cancel = await s.command(
    `/watches/${watch.id}/occurrences/${failed.occurrences[0]!.id}/cancel`,
    {},
  );
  assert.deepEqual([cancel.status, cancel.code], [409, "conflict"]);

  await s.f.configure({ agent: { runtime: "claude" } });
  s.tick();
  const removed = await s.command(`/watches/${watch.id}/remove`, {
    revision: failed.revision,
  });
  assert.deepEqual(outcomes(removed.watch!), ["failed"]);
  await settle();
  assert.equal(s.f.runtime.turns, 2);
  assert.equal(runsOf(s.f, taskId).length, 1);
});

test("a failed occurrence with an answer owed starts no turn after a restart", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the domain renewals");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(s.f.runtime.ask(turn, { question: "Renew now?" }).success, true);
  assert.equal((await answer(s, await s.decision(home, taskId))).status, 200);
  await s.f.configure({});
  s.f.runtime.complete(turn, "failed");
  await untilTaskWorkSettles(s.f, taskId);
  await s.f.configure({ agent: { runtime: "claude" } });
  await s.restart();
  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, 2);
  assert.equal(runsOf(s.f, taskId).length, 1);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["failed"]);
});

test("a quiet occurrence after unsuccessful ones is a recovery, even with a pending one between", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the queue depth");
  const watch = await s.create(home, 60);
  const first = await s.occur(watch.id, hour);
  s.f.runtime.complete(first.turn, "failed");
  await untilTaskWorkSettles(s.f, first.taskId);
  const second = await s.occur(watch.id, hour);
  const third = await s.occur(watch.id, 30 * minute + hour);
  s.f.runtime.reply(third.turn, "Back to normal.");
  await untilTaskWorkSettles(s.f, third.taskId);
  const read = await s.watch(watch.id);
  assert.deepEqual(
    read.occurrences.map((o) => [o.outcome, o.recovered]),
    [
      ["quiet", true],
      ["pending", false],
      ["failed", false],
    ],
  );
  // The pending one settling quiet later never takes the recovery back.
  s.f.runtime.reply(second.turn, "All clear.");
  await untilTaskWorkSettles(s.f, second.taskId);
  assert.deepEqual(
    (await s.watch(watch.id)).occurrences.map((o) => [o.outcome, o.recovered]),
    [
      ["quiet", true],
      ["quiet", true],
      ["failed", false],
    ],
  );
});

test("an occurrence keeps every attempt: a run that succeeded stays listed after its answer's run fails, which is final", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the renewals");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(s.f.runtime.ask(turn, { question: "Renew now?" }).success, true);
  s.f.runtime.reply(turn, "Waiting on you.");
  await untilTaskWorkSettles(s.f, taskId);
  assert.equal((await answer(s, await s.decision(home, taskId))).status, 200);
  await until(() => s.f.runtime.turns === turn + 1);
  s.f.runtime.complete(turn + 1, "failed");
  await untilTaskWorkSettles(s.f, taskId);
  s.tick();
  const [occurrence] = (await s.watch(watch.id)).occurrences;
  assert.equal(occurrence?.outcome, "failed");
  assert.equal(taskState(s, taskId), "done");
  assert.deepEqual(
    occurrence?.attempts.map((a) => a.state),
    ["done", "failed"],
  );
  const listed = assistantWatchListResponseSchema.parse(
    await (await s.get("/watches")).json(),
  ).watches[0]!.occurrences[0];
  assert.deepEqual(listed?.attempts, occurrence?.attempts);
});

test("a held gap never moves: an older occurrence settling quiet after newer failures leaves it, and an archived thread stays archived", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the build farm");
  const watch = await s.create(home, 60);
  const visible = async () => (await s.inbox()).map((row) => row.threadId);
  const fail = async () => {
    const { turn, taskId } = await s.occur(watch.id, hour);
    s.f.runtime.complete(turn, "failed");
    await untilTaskWorkSettles(s.f, taskId);
  };
  // The first never finishes and overruns; then two fail.
  const overdue = await s.occur(watch.id, hour);
  await fail();
  await fail();
  const gapped = await s.watch(watch.id);
  assert.equal(gapped.gap?.since, s.now);
  assert.ok((await visible()).includes(home));
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);
  assert.ok(!(await visible()).includes(home));

  await fail();
  s.advance(minute);
  s.f.runtime.reply(overdue.turn, "Finally done.");
  await untilTaskWorkSettles(s.f, overdue.taskId);
  s.tick();
  const held = await s.watch(watch.id);
  assert.deepEqual(outcomes(held), ["failed", "failed", "failed", "quiet"]);
  assert.equal(held.gap?.since, gapped.gap?.since);
  assert.equal(held.occurrences.at(-1)?.recovered, false);
  assert.ok(!(await visible()).includes(home));
  assert.ok(
    (
      assistantInboxResponseSchema.parse(
        await (await s.get("/inbox?view=archived")).json(),
      ).rows as { threadId: string; watchGap?: { since: number } }[]
    ).some(
      (r) => r.threadId === home && r.watchGap?.since === gapped.gap?.since,
    ),
  );
});

test("a held gap never moves: the third failure's decision is withdrawn, so answering it starts nothing", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the payroll export");
  const watch = await s.create(home, 60);
  const visible = async () => (await s.inbox()).map((row) => row.threadId);
  for (let i = 0; i < 2; i++) {
    const { turn, taskId } = await s.occur(watch.id, hour);
    s.f.runtime.complete(turn, "failed");
    await untilTaskWorkSettles(s.f, taskId);
  }
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(s.f.runtime.ask(turn, { question: "Retry now?" }).success, true);
  s.f.runtime.complete(turn, "failed");
  await untilTaskWorkSettles(s.f, taskId);
  const gapped = await s.watch(watch.id);
  assert.equal(gapped.gap?.since, s.now);
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);

  s.advance(minute);
  assert.equal((await answer(s, await s.decision(home, taskId))).status, 409);
  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, turn);
  const held = await s.watch(watch.id);
  assert.equal(held.gap?.since, gapped.gap?.since);
  assert.deepEqual(outcomes(held), ["failed", "failed", "failed"]);
  assert.ok(!(await visible()).includes(home));
});

test("a held gap never moves while failures that asked decisions come under edited intervals and their answers are refused", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the ticket queue");
  const watch = await s.create(home, 60);
  const visible = async () => (await s.inbox()).map((row) => row.threadId);
  const quiet = await s.occur(watch.id, hour);
  s.f.runtime.reply(quiet.turn, "Queue is empty.");
  await untilTaskWorkSettles(s.f, quiet.taskId);
  const asked: string[] = [];
  for (const [ms, next] of [
    [hour, 30],
    [30 * minute, 5],
    [5 * minute, undefined],
  ] as const) {
    const { turn, taskId } = await s.occur(watch.id, ms);
    assert.equal(
      s.f.runtime.ask(turn, { question: "Escalate the oldest ticket?" })
        .success,
      true,
    );
    s.f.runtime.complete(turn, "failed");
    await untilTaskWorkSettles(s.f, taskId);
    asked.push(taskId);
    if (next !== undefined) {
      const edited = await s.command(`/watches/${watch.id}`, {
        revision: (await s.watch(watch.id)).revision,
        intervalMinutes: next,
      });
      assert.equal(edited.status, 200);
    }
  }
  const gapped = await s.watch(watch.id);
  assert.deepEqual(outcomes(gapped), ["failed", "failed", "failed", "quiet"]);
  assert.equal(gapped.gap?.since, s.now);
  assert.equal((await s.post(`/threads/${home}/archive`, {})).status, 200);

  const turns = s.f.runtime.turns;
  s.advance(minute);
  for (const taskId of asked)
    assert.equal((await answer(s, await s.decision(home, taskId))).status, 409);
  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, turns);
  assert.equal((await s.watch(watch.id)).gap?.since, gapped.gap?.since);
  assert.ok(!(await visible()).includes(home));
});

test("a cancel replayed after a failure past its commit releases the native question the failure left waiting", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the boarding gate");
  const watch = await s.create(home, 60);
  const { turn } = await s.occur(watch.id, hour);
  const asked = s.f.runtime.native(turn, seat);
  let settled = false;
  void asked.then(() => {
    settled = true;
  });
  await until(() =>
    Boolean(
      s.f.db.prepare("SELECT 1 FROM questions WHERE kind = 'native'").get(),
    ),
  );
  const occurrence = (await s.watch(watch.id)).occurrences[0]!;
  t.mock.method(
    Runner.prototype,
    "releaseNative",
    () => {
      throw new Error("Injected failure");
    },
    { times: 1 },
  );
  const commandId = randomUUID();
  const path = `/watches/${watch.id}/occurrences/${occurrence.id}/cancel`;
  const first = await s.command(path, { commandId });
  assert.deepEqual(
    [first.status, first.code],
    [503, "command-outcome-unknown"],
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(settled, false);
  const replayed = await s.command(path, { commandId });
  assert.equal(replayed.status, 200);
  assert.deepEqual(outcomes(replayed.watch!), ["cancelled"]);
  assert.ok((await asked) instanceof Error);
});

test("a dismissal replayed after a failure past its commit settles the watch run", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the subscriptions");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(
    s.f.runtime.ask(turn, { question: "Cancel the trial?" }).success,
    true,
  );
  s.f.runtime.reply(turn, "Waiting on you.");
  await untilTaskWorkSettles(s.f, taskId);
  const decision = await s.decision(home, taskId);
  t.mock.method(
    Watches.prototype,
    "finished",
    () => {
      throw new Error("Injected failure");
    },
    { times: 1 },
  );
  const commandId = randomUUID();
  const path = `/decisions/${decision.id}/dismiss`;
  const body = { commandId, expectedRevision: decision.revision };
  assert.equal((await s.post(path, body)).status, 503);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["pending"]);
  assert.equal((await s.post(path, body)).status, 200);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["quiet"]);
});

test("a failed watch run closes with its failure: when settling it throws, its decisions still can't be answered and nothing runs again", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the price feed");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(
    s.f.runtime.ask(turn, { question: "Pause the feed?" }).success,
    true,
  );
  assert.equal(
    s.f.runtime.ask(turn, { question: "Notify the desk?" }).success,
    true,
  );
  t.mock.method(
    Watches.prototype,
    "finished",
    () => {
      throw new Error("Injected failure");
    },
    { times: 1 },
  );
  s.f.runtime.complete(turn, "failed");
  await untilTaskWorkSettles(s.f, taskId);
  assert.equal(taskState(s, taskId), "done");
  const turns = s.f.runtime.turns;
  const decisions = (await s.readThread(home)).decisions.filter(
    (d) => d.taskId === taskId,
  );
  assert.equal(decisions.length, 2);
  for (const decision of decisions)
    assert.equal((await answer(s, decision)).status, 409);
  await settle();
  assert.equal(s.f.runtime.turns, turns);
  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, turns);
  assert.equal(runsOf(s.f, taskId).length, 1);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["failed"]);
});

test("a watch run whose failure committed but whose task a crash left open is closed at the next start before any run, so its owed answer never runs", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the vendor portal");
  const watch = await s.create(home, 60);
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(
    s.f.runtime.ask(turn, { question: "Log in again?" }).success,
    true,
  );
  s.f.runtime.reply(turn, "Waiting on you.");
  await untilTaskWorkSettles(s.f, taskId);
  // The answer's run fails before its prompt is handed over.
  s.f.runtime.refuseNext = true;
  assert.equal((await answer(s, await s.decision(home, taskId))).status, 200);
  await until(() => runsOf(s.f, taskId).length === 2);
  await untilTaskWorkSettles(s.f, taskId);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["failed"]);
  const turns = s.f.runtime.turns;
  // The process died after the failure committed, before its task was closed.
  await s.restart(() => {
    s.f.db.prepare("UPDATE tasks SET state = 'open' WHERE id = ?").run(taskId);
  });
  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, turns);
  assert.equal(runsOf(s.f, taskId).length, 2);
  assert.equal(taskState(s, taskId), "done");
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["failed"]);
});
test("an answer recorded while a watch run was in flight at a crash never runs: the run fails at the next start and is final", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the invoice queue");
  const watch = await s.create(home, 60);
  for (let i = 0; i < 2; i++) {
    const { turn, taskId } = await s.occur(watch.id, hour);
    s.f.runtime.complete(turn, "failed");
    await untilTaskWorkSettles(s.f, taskId);
  }
  const { turn, taskId } = await s.occur(watch.id, hour);
  assert.equal(
    s.f.runtime.ask(turn, { question: "Pay it now?" }).success,
    true,
  );
  assert.equal((await answer(s, await s.decision(home, taskId))).status, 200);
  assert.equal((await s.watch(watch.id)).gap, null);
  const run = runsOf(s.f, taskId)[0]!;
  const turns = s.f.runtime.turns;
  // The process died mid-turn, with the answer recorded and owed to the agent.
  await s.restart(() => {
    s.f.db
      .prepare(
        "UPDATE runs SET state = 'running', finishedAt = NULL WHERE id = ?",
      )
      .run(run);
    s.f.db.prepare("UPDATE tasks SET state = 'open' WHERE id = ?").run(taskId);
  });
  s.tick();
  await settle();
  assert.equal(s.f.runtime.turns, turns);
  assert.equal(runsOf(s.f, taskId).length, 1);
  assert.equal(taskState(s, taskId), "done");
  const restarted = await s.watch(watch.id);
  assert.deepEqual(outcomes(restarted), ["failed", "failed", "failed"]);
  // The crashed run is one failure, as any other: the third makes the gap.
  assert.equal(restarted.gap?.since, s.now);
});

test("an ordinary task never reaches the watch failure hook: its failed run is recorded and recovery completes even when that hook throws", async (t) => {
  const s = await setup(t);
  t.mock.method(Watches.prototype, "closeFailed", () => {
    throw new Error("Injected failure");
  });
  const turn = s.f.runtime.turns + 1;
  const started = await s.post("/threads", { text: "Book the dentist" });
  assert.equal(started.status, 201);
  const taskId = assistantThreadResponseSchema.parse(await started.json())
    .thread.tasks[0]!.id;
  await until(() => s.f.runtime.turns === turn);
  s.f.runtime.complete(turn, "failed");
  await untilTaskWorkSettles(s.f, taskId);
  const recorded = () =>
    s.f.db
      .prepare("SELECT state, finishedAt FROM runs WHERE taskId = ?")
      .all(taskId) as { state: string; finishedAt: number | null }[];
  assert.deepEqual(
    recorded().map((r) => [r.state, r.finishedAt !== null]),
    [["failed", true]],
  );

  // A crash leaves its run in flight; the next start fails it and completes recovery.
  await s.restart(() => {
    s.f.db
      .prepare(
        "UPDATE runs SET state = 'running', finishedAt = NULL WHERE taskId = ?",
      )
      .run(taskId);
  });
  assert.deepEqual(
    recorded().map((r) => [r.state, r.finishedAt !== null]),
    [["failed", true]],
  );
  assert.equal((await s.get("/inbox")).status, 200);
});

test("an occurrence whose run could not be started is started by the next scheduler check, once", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the build queue");
  const watch = await s.create(home, 60);
  const turns = s.f.runtime.turns;
  t.mock.method(
    Runner.prototype,
    "schedule",
    () => {
      throw new Error("Injected failure");
    },
    { times: 1 },
  );
  s.advance(hour);
  s.tick();
  const [occurrence] = (await s.watch(watch.id)).occurrences;
  assert.equal(occurrence?.outcome, "pending");
  assert.equal(runsOf(s.f, occurrence!.taskId).length, 0);
  await settle();
  assert.equal(s.f.runtime.turns, turns);

  s.tick();
  await until(() => s.f.runtime.turns === turns + 1);
  assert.equal(runsOf(s.f, occurrence!.taskId).length, 1);
  s.tick();
  await settle();
  assert.equal(runsOf(s.f, occurrence!.taskId).length, 1);
  assert.equal(s.f.runtime.turns, turns + 1);
});

test("a scheduler check right after an occurrence started starts no second run", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the release notes");
  const watch = await s.create(home, 60);
  const { taskId } = await s.occur(watch.id, hour);
  s.tick();
  s.tick();
  await settle();
  assert.equal(runsOf(s.f, taskId).length, 1);
});

test("an occurrence queued with no agent configured starts at the next scheduler check once one is, without a restart", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch the status board");
  await s.f.configure({});
  const watch = await s.create(home, 60);
  s.advance(hour);
  s.tick();
  const [occurrence] = (await s.watch(watch.id)).occurrences;
  assert.equal(runsOf(s.f, occurrence!.taskId).length, 0);
  const turns = s.f.runtime.turns;
  await s.f.configure({ agent: { runtime: "claude" } });
  s.tick();
  await until(() => s.f.runtime.turns === turns + 1);
  assert.equal(runsOf(s.f, occurrence!.taskId).length, 1);
  assert.deepEqual(outcomes(await s.watch(watch.id)), ["pending"]);
});

test("a link kept by both the home thread and its watch shows the usability its run gets, under the lifetime the run quotes it with", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch supplier prices");
  const target = await s.thread("Price sources");
  assert.equal(
    (
      await s.post(`/threads/${home}/context-links`, {
        threadId: target,
        lifetime: "thread",
      })
    ).status,
    201,
  );
  const watch = await s.create(home, 60, "Check supplier prices");
  assert.equal(
    (
      await s.command(`/watches/${watch.id}/context-links`, {
        threadId: target,
      })
    ).status,
    201,
  );
  // Two messages of this size never fit one quote, so a quote is the newest alone.
  // Padded until that quote is exactly 64 KiB under "watch", it is one byte too long under the
  // longer "thread" head: only the lifetime the run uses (thread) cannot quote it.
  const [older, newest] = s.f.db
    .prepare(
      "SELECT id, text FROM messages WHERE threadId = ? ORDER BY sequence DESC LIMIT 2",
    )
    .all(target)
    .reverse() as { id: string; text: string }[];
  const setText = s.f.db.prepare("UPDATE messages SET text = ? WHERE id = ?");
  setText.run("a".repeat(60 * 1024), older!.id);
  const watchBytes = () =>
    Buffer.byteLength(quotedLink(s.f.db, target, "watch", []).line);
  const base = "a".repeat(62 * 1024);
  setText.run(base, newest!.id);
  setText.run(base + "a".repeat(64 * 1024 - watchBytes()), newest!.id);
  assert.equal(watchBytes(), 64 * 1024);
  assert.equal(quotedLink(s.f.db, target, "watch", []).withheld, undefined);
  assert.equal(quotedLink(s.f.db, target, "thread", []).withheld, "too-large");

  const run = await s.occur(watch.id, hour);
  const line = s.f.runtime.prompts[run.turn - 1]!.split("\n").find((l) =>
    l.startsWith(`{"threadId":"${target}"`),
  );
  assert.deepEqual(JSON.parse(line!), {
    threadId: target,
    lifetime: "thread",
    withheld: "too-large",
  });
  const { context } = await s.watch(watch.id);
  assert.deepEqual(
    [...context.inherited, ...context.links].map((l) => [
      l.threadId,
      l.usable,
      l.reason,
    ]),
    [
      [target, false, "too-large"],
      [target, false, "too-large"],
    ],
  );
});

test("a watch read shows every link as it stood when the read began, even if links change while it waits", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Watch supplier prices");
  const target = await s.thread("Price sources");
  const linked = await s.post(`/threads/${home}/context-links`, {
    threadId: target,
    lifetime: "thread",
  });
  assert.equal(linked.status, 201);
  const homeLink = assistantThreadResponseSchema.parse(await linked.json())
    .thread.context.links[0]!;
  const watch = await s.create(home, 60, "Check supplier prices");
  const own = await s.command(`/watches/${watch.id}/context-links`, {
    threadId: target,
  });
  assert.equal(own.status, 201);
  const ownLink = own.watch!.context.links[0]!;

  // The read waits in its first await, on the installation's exclusions.
  const held = gate();
  const read = s.f.service.watches.read(watch.id, {
    exclusions: async () => {
      await held.wait();
      return [];
    },
  } as never);
  await held.reached;
  assert.equal(
    (
      await s.post(
        `/watches/${watch.id}/context-links/${ownLink.id}/revoke`,
        {},
      )
    ).status,
    200,
  );
  assert.equal(
    (await s.post(`/threads/${home}/context-links/${homeLink.id}/revoke`, {}))
      .status,
    200,
  );
  held.release();

  const { context } = (await read).watch;
  assert.deepEqual(
    context.inherited.map((l) => l.id),
    [homeLink.id],
  );
  assert.deepEqual(
    context.links.map((l) => l.id),
    [ownLink.id],
  );
  assert.deepEqual((await s.watch(watch.id)).context.links, []);
});

test("an imported watch's thread keeps its name as the title before and after an occurrence runs", async (t) => {
  const s = await setup(t);
  const { watchId, threadId } = importWatch(
    s.f.db,
    parseWatchFile(
      "---\nname: Release nudge\nintervalMinutes: 60\n---\nCheck the release status\n",
    ),
    { active: true, now: s.now },
  );
  const shown = async () => ({
    thread: (await s.readThread(threadId)).title,
    inbox: (await s.inbox()).find((r) => r.threadId === threadId)?.title,
    watch: (await s.watch(watchId)).homeThreadTitle,
  });
  const named = {
    thread: "Release nudge",
    inbox: "Release nudge",
    watch: "Release nudge",
  };
  assert.deepEqual(await shown(), named);
  await s.occur(watchId, hour);
  assert.deepEqual(await shown(), named);
});

test("a watch made on an existing thread leaves the operator's own first line as its title", async (t) => {
  const s = await setup(t);
  const home = await s.thread("Track the 2.0 release");
  const watch = await s.create(home);
  await s.occur(watch.id, hour);
  assert.equal((await s.readThread(home)).title, "Track the 2.0 release");
  assert.equal(
    (await s.inbox()).find((r) => r.threadId === home)?.title,
    "Track the 2.0 release",
  );
  assert.equal(
    (await s.watch(watch.id)).homeThreadTitle,
    "Track the 2.0 release",
  );
});
