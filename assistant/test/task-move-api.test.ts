import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { ApiError } from "../server/assistant.js";
import {
  createFixture,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const minute = 60_000;
const start = Date.parse("2026-12-14T09:00:00Z");
const ok = () => {};

/** Every table a move could write, as rows in a stable order. */
const moveTables = [
  "threads",
  "tasks",
  "messages",
  "runs",
  "questions",
  "context_links",
  "task_moves",
  "receipts",
];

/** A service whose clock the test drives, with the assistant called directly. */
async function setup(t: TestContext) {
  let now = start;
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  const access = () => f.service.access();
  const assistant = () => f.service.assistant;
  const s = {
    f,
    advance(ms: number) {
      now += ms;
    },
    now: () => now,
    /** Starts a thread whose task's turn is left running; returns ids and the turn. */
    async thread(
      text: string,
      context?: { threadId: string; lifetime: string }[],
    ) {
      const turn = f.runtime.turns + 1;
      const { response } = await assistant().start(
        { commandId: randomUUID(), text, ...(context ? { context } : {}) },
        access(),
      );
      await until(() => f.runtime.turns === turn);
      return {
        threadId: response.thread.id,
        taskId: response.thread.tasks[0]!.id,
        turn,
      };
    },
    /** A follow-up whose task's turn is left running. */
    async followUp(
      threadId: string,
      text: string,
      context?: { threadId: string; lifetime: string }[],
    ) {
      const turn = f.runtime.turns + 1;
      const { response } = await assistant().followUp(
        threadId,
        { commandId: randomUUID(), text, ...(context ? { context } : {}) },
        access(),
      );
      await until(() => f.runtime.turns === turn);
      return { threadId, taskId: response.thread.tasks.at(-1)!.id, turn };
    },
    /** Replies and finishes the turn, and waits until its task's run has settled. */
    async settle(task: { taskId: string; turn: number }, reply: string) {
      f.runtime.reply(task.turn, reply);
      await untilTaskWorkSettles(f, task.taskId);
    },
    /** The agent asks and ends its turn: the task waits on an open decision, with no run in flight. */
    async ask(task: { taskId: string; turn: number }) {
      assert.equal(
        f.runtime.ask(task.turn, { question: "Which day?" }).success,
        true,
      );
      f.runtime.complete(task.turn);
      await untilTaskWorkSettles(f, task.taskId);
    },
    read: async (threadId: string) =>
      (await assistant().read(threadId, access())).thread,
    move: (
      threadId: string,
      taskId: string,
      body: { commandId?: string; revision: number; to: unknown },
    ) =>
      assistant().moveTask(
        threadId,
        taskId,
        { commandId: randomUUID(), ...body },
        access(),
        ok,
      ),
    snapshot: () =>
      Object.fromEntries(
        moveTables.map((table) => [
          table,
          f.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        ]),
      ),
    access,
  };
  return s;
}

/** Whether `error` is the refusal `status` with `code`. */
const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof ApiError && error.status === status && error.code === code;

test("moving a task between threads moves its messages, runs, decisions and request link, leaves entries in both, and survives a restart", async (t) => {
  const s = await setup(t);
  const kept = await s.thread("Kept notes K-KEPT");
  await s.settle(kept, "K-KEPT-REPLY");
  const requested = await s.thread("Request notes R-REQ");
  await s.settle(requested, "R-REQ-REPLY");
  const a1 = await s.thread("Alpha first A-FIRST");
  await s.settle(a1, "A-FIRST-REPLY");
  const a = a1.threadId;
  await s.f.service.assistant.link(
    a,
    { commandId: randomUUID(), threadId: kept.threadId, lifetime: "thread" },
    s.access(),
    ok,
  );
  const a2 = await s.followUp(a, "Alpha misfiled A-MISFILED", [
    { threadId: requested.threadId, lifetime: "request" },
  ]);
  await s.ask(a2);
  const a3 = await s.followUp(a, "Alpha later A-LATER");
  await s.settle(a3, "A-LATER-REPLY");
  // The destination's own request is open too, and was started after the moved one.
  const b1 = await s.thread("Beta home B-HOME");
  await s.ask(b1);
  const b = b1.threadId;
  await s.f.service.assistant.threadCommand(
    a,
    "archive",
    { commandId: randomUUID() },
    s.access(),
    ok,
  );
  const sourceBefore = await s.read(a);
  const destinationBefore = await s.read(b);
  const decision = sourceBefore.decisions.find((d) => d.taskId === a2.taskId)!;
  assert.equal(decision.status, "open");
  const moved = sourceBefore.messages.filter((m) => m.taskId === a2.taskId);
  assert.ok(moved.length > 0);

  s.advance(5 * minute);
  const commandId = randomUUID();
  const request = {
    commandId,
    revision: sourceBefore.context.revision,
    to: { threadId: b },
  };
  const { thread: source } = await s.move(a, a2.taskId, request);

  // The source keeps the moved-to entry where the task was, and nothing of the task.
  const later = sourceBefore.messages.find((m) => m.taskId === a3.taskId)!;
  assert.deepEqual(source.moves, [
    {
      id: source.moves[0]!.id,
      taskId: a2.taskId,
      direction: "out",
      threadId: b,
      threadTitle: "Beta home B-HOME",
      taskTitle: "Alpha misfiled A-MISFILED",
      movedAt: s.now(),
      beforeMessageId: later.id,
      position: source.moves[0]!.position,
    },
  ]);
  assert.ok(source.moves[0]!.position! > 0);
  assert.ok(source.messages.every((m) => m.taskId !== a2.taskId));
  assert.ok(source.tasks.every((task) => task.id !== a2.taskId));
  assert.ok(source.decisions.every((d) => d.taskId !== a2.taskId));
  assert.deepEqual(
    source.context.links.map((l) => [l.threadId, l.lifetime]),
    [[kept.threadId, "thread"]],
  );
  assert.ok(source.context.revision > sourceBefore.context.revision);
  // Archive, snooze and pin of either thread are the move's business only as before.
  assert.equal(source.archivedAt, sourceBefore.archivedAt);
  assert.equal(source.title, sourceBefore.title);

  // The destination has the task after its own messages, in order, with its runs and decision.
  const destination = await s.read(b);
  assert.deepEqual(
    destination.messages.slice(destinationBefore.messages.length),
    moved,
  );
  const task = destination.tasks.find((x) => x.id === a2.taskId)!;
  assert.equal(task.status, "waiting");
  assert.equal(task.runs.length, 1);
  assert.deepEqual(
    destination.decisions.find((d) => d.id === decision.id),
    { ...decision, threadId: b },
  );
  assert.deepEqual(destination.moves, [
    {
      id: source.moves[0]!.id,
      taskId: a2.taskId,
      direction: "in",
      threadId: a,
      threadTitle: "Alpha first A-FIRST",
      taskTitle: "Alpha misfiled A-MISFILED",
      movedAt: s.now(),
      beforeMessageId: null,
      position: null,
    },
  ]);
  assert.deepEqual(
    destination.context.links.map((l) => [l.threadId, l.lifetime, l.taskId]),
    [[requested.threadId, "request", a2.taskId]],
  );
  assert.ok(destination.context.revision > destinationBefore.context.revision);
  assert.equal(destination.archivedAt, null);
  // The newest open request is the one shown last, not the one inserted last.
  assert.equal(destination.context.requestTaskId, a2.taskId);

  // Today names the destination; the Inbox counts follow the task; a move is activity in both.
  const today = await s.f.service.assistant.today(s.access());
  assert.equal(today.decisions.find((d) => d.id === decision.id)?.threadId, b);
  const inbox = await s.f.service.assistant.inbox(s.access());
  const row = inbox.rows.find((r) => r.threadId === b)!;
  assert.deepEqual([row.openDecisions, row.updatedAt], [2, s.now()]);
  const archived = await s.f.service.assistant.inbox(s.access(), "archived");
  const sourceRow = archived.rows.find((r) => r.threadId === a)!;
  assert.deepEqual(
    [sourceRow.openDecisions, sourceRow.updatedAt],
    [0, s.now()],
  );

  // A replay returns the same source thread and moves nothing more; a stale revision conflicts.
  const written = s.snapshot();
  assert.deepEqual((await s.move(a, a2.taskId, request)).thread, source);
  assert.deepEqual(s.snapshot(), written);
  await assert.rejects(
    s.move(a, a2.taskId, { ...request, to: { newThread: true } }),
    refused(409, "conflict"),
  );
  assert.deepEqual(s.snapshot(), written);
  await assert.rejects(
    s.move(a, a3.taskId, {
      revision: sourceBefore.context.revision,
      to: { threadId: b },
    }),
    refused(409, "conflict"),
  );
  assert.deepEqual(s.snapshot(), written);

  // The next run sees the destination and its own request link, never the source or its kept link.
  const turn = s.f.runtime.turns + 1;
  await s.f.service.assistant.answer(
    decision.id,
    {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: [], text: "Friday" } },
    },
    s.access(),
    ok,
  );
  await until(() => s.f.runtime.turns === turn);
  const prompt = s.f.runtime.prompts.at(-1)!;
  assert.match(prompt, /B-HOME/);
  assert.match(prompt, /R-REQ/);
  for (const absent of ["A-FIRST", "A-LATER", "K-KEPT"])
    assert.doesNotMatch(prompt, new RegExp(absent));
  // Its reply lands in its new thread.
  await s.settle({ taskId: a2.taskId, turn }, "MOVED-REPLY");
  assert.equal((await s.read(b)).messages.at(-1)?.text, "MOVED-REPLY");

  // A restart keeps all of it.
  const shown = [await s.read(a), await s.read(b)];
  await s.f.reopen();
  assert.deepEqual([await s.read(a), await s.read(b)], shown);
});

test("a task moved to a new thread starts a top-level thread, and moving it back keeps both entries in each", async (t) => {
  const s = await setup(t);
  const a1 = await s.thread("Plan the garden");
  await s.settle(a1, "Planted.");
  const a = a1.threadId;
  const a2 = await s.followUp(a, "Book the dentist");
  await s.settle(a2, "Booked.");
  s.f.service.assistant.pin(a, { pinned: true }, ok);
  const before = await s.read(a);

  s.advance(minute);
  const { thread: source } = await s.move(a, a2.taskId, {
    revision: before.context.revision,
    to: { newThread: true },
  });
  const n = source.moves[0]!.threadId;
  assert.equal(source.pinnedAt, before.pinnedAt);
  assert.equal(source.archivedAt, null);
  const created = await s.read(n);
  assert.equal(created.title, "Book the dentist");
  assert.deepEqual(
    [created.archivedAt, created.pinnedAt, created.createdAt],
    [null, null, s.now()],
  );
  assert.deepEqual(
    created.tasks.map((task) => task.id),
    [a2.taskId],
  );
  assert.deepEqual(
    created.messages.map((m) => m.text),
    ["Book the dentist", "Booked."],
  );
  const inbox = await s.f.service.assistant.inbox(s.access());
  assert.ok(inbox.rows.some((r) => r.threadId === n));

  // Moving it back is another move: it returns after the source's messages, both entries stay.
  s.advance(minute);
  await s.move(n, a2.taskId, {
    revision: created.context.revision,
    to: { threadId: a },
  });
  const restored = await s.read(a);
  assert.deepEqual(
    restored.messages.map((m) => m.text),
    ["Plan the garden", "Planted.", "Book the dentist", "Booked."],
  );
  assert.deepEqual(
    restored.moves.map((m) => [m.direction, m.threadId, m.taskTitle]),
    [
      ["out", n, "Book the dentist"],
      ["in", n, "Book the dentist"],
    ],
  );
  // The entry stays where the task was, before the message now after it: its own, moved back.
  assert.equal(restored.moves[0]!.beforeMessageId, restored.messages[2]!.id);
  const emptied = await s.read(n);
  assert.deepEqual(emptied.messages, []);
  assert.deepEqual(emptied.tasks, []);
  // A thread every request left keeps the title of the first one moved out.
  assert.equal(emptied.title, "Book the dentist");
  assert.deepEqual(
    emptied.moves.map((m) => [m.direction, m.threadId, m.threadTitle]),
    [
      ["in", a, "Plan the garden"],
      ["out", a, "Plan the garden"],
    ],
  );
  assert.ok(emptied.context.revision > created.context.revision);

  await s.f.reopen();
  assert.deepEqual(await s.read(a), restored);
  assert.deepEqual(await s.read(n), emptied);
});

test("a move is refused, writing nothing, for an in-flight run, a watch occurrence's task, the same thread or anything unknown", async (t) => {
  const s = await setup(t);
  const a1 = await s.thread("Track the parcel");
  await s.settle(a1, "Tracked.");
  const a = a1.threadId;
  const other = await s.thread("Other subject");
  await s.settle(other, "Done.");
  const b = other.threadId;
  const finished = await s.followUp(a, "Finished later");
  const { response } = await s.f.service.watches.create(
    {
      commandId: randomUUID(),
      homeThreadId: a,
      instruction: "Check",
      intervalMinutes: 60,
    },
    s.access(),
    ok,
  );
  const watchId = response.watch.id;
  s.f.runtime.complete(finished.turn);
  await untilTaskWorkSettles(s.f, finished.taskId);
  // A new follow-up's run is left in flight; the watch's occurrence runs and finishes.
  const inFlight = await s.followUp(a, "Run in flight");
  const turn = s.f.runtime.turns + 1;
  s.advance(60 * minute);
  s.f.service.watches.tick();
  await until(() => s.f.runtime.turns === turn);
  const occurrence = (await s.f.service.watches.read(watchId, s.access())).watch
    .occurrences[0]!.taskId;
  s.f.runtime.reply(turn, "Checked.");
  await untilTaskWorkSettles(s.f, occurrence);

  const { revision } = (await s.read(a)).context;
  const written = s.snapshot();
  const cases: [Promise<unknown>, number, string][] = [
    [
      s.move(a, inFlight.taskId, { revision, to: { threadId: b } }),
      409,
      "conflict",
    ],
    [s.move(a, occurrence, { revision, to: { threadId: b } }), 409, "conflict"],
    [
      s.move(a, a1.taskId, { revision, to: { threadId: a } }),
      400,
      "invalid-input",
    ],
    [
      s.move(randomUUID(), a1.taskId, { revision, to: { threadId: b } }),
      404,
      "not-found",
    ],
    [
      s.move(a, randomUUID(), { revision, to: { threadId: b } }),
      404,
      "not-found",
    ],
    [
      s.move(a, other.taskId, { revision, to: { threadId: b } }),
      404,
      "not-found",
    ],
    [
      s.move(a, a1.taskId, { revision, to: { threadId: randomUUID() } }),
      404,
      "not-found",
    ],
  ];
  for (const [refusal, status, code] of cases)
    await assert.rejects(refusal, refused(status, code));
  assert.deepEqual(s.snapshot(), written);
  // A task whose run finished can move.
  const { thread } = await s.move(a, finished.taskId, {
    revision,
    to: { threadId: b },
  });
  assert.equal(thread.moves.length, 1);
});

test("a write failure inside a move leaves nothing moved, and the service keeps serving", async (t) => {
  const s = await setup(t);
  const a1 = await s.thread("First request");
  await s.settle(a1, "First reply.");
  const a = a1.threadId;
  const linked = await s.thread("Linked");
  await s.settle(linked, "Linked reply.");
  const a2 = await s.followUp(a, "Second request", [
    { threadId: linked.threadId, lifetime: "request" },
  ]);
  await s.settle(a2, "Second reply.");
  const b = (await s.thread("Elsewhere")).threadId;
  const { revision } = (await s.read(a)).context;
  const written = s.snapshot();
  // The last write of the move fails, after its messages, task and links were rewritten.
  s.f.db.exec(
    "CREATE TEMP TRIGGER fail_move BEFORE INSERT ON task_moves BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
  );
  const request = { commandId: randomUUID(), revision, to: { threadId: b } };
  await assert.rejects(s.move(a, a2.taskId, request), /disk I\/O error/);
  assert.deepEqual(s.snapshot(), written);
  s.f.db.exec("DROP TRIGGER fail_move");
  // Nothing recorded the command, so sending it again moves the task once.
  const { thread } = await s.move(a, a2.taskId, request);
  assert.equal(thread.moves.length, 1);
  assert.ok((await s.read(b)).tasks.some((task) => task.id === a2.taskId));
});

test("a request link to the destination is revoked by the move and kept in the source for audit", async (t) => {
  const s = await setup(t);
  const b1 = await s.thread("Destination");
  await s.settle(b1, "Here.");
  const a1 = await s.thread("Source");
  await s.settle(a1, "There.");
  const a2 = await s.followUp(a1.threadId, "Belongs in the destination", [
    { threadId: b1.threadId, lifetime: "request" },
  ]);
  await s.ask(a2);
  const before = await s.read(a1.threadId);
  s.advance(minute);
  const { thread: source } = await s.move(a1.threadId, a2.taskId, {
    revision: before.context.revision,
    to: { threadId: b1.threadId },
  });
  assert.deepEqual(source.context.links, []);
  assert.ok(source.context.revision > before.context.revision);
  assert.deepEqual(
    s.f.db
      .prepare("SELECT threadId, revokedAt FROM context_links WHERE taskId = ?")
      .all(a2.taskId)
      .map((row) => ({ ...row })),
    [{ threadId: a1.threadId, revokedAt: s.now() }],
  );
  assert.deepEqual((await s.read(b1.threadId)).context.links, []);
});

test("a thread never reuses the sequences its moved-out tasks left, so each moved-to entry keeps its place", async (t) => {
  const s = await setup(t);
  const one = await s.thread("one");
  await s.settle(one, "one done");
  const a = one.threadId;
  const two = await s.followUp(a, "two");
  await s.settle(two, "two done");
  const three = await s.followUp(a, "three");
  await s.settle(three, "three done");
  const b = (await s.thread("elsewhere")).threadId;
  for (const task of [two, three])
    await s.move(a, task.taskId, {
      revision: (await s.read(a)).context.revision,
      to: { threadId: b },
    });
  const four = await s.followUp(a, "four");
  await s.settle(four, "four done");
  await s.followUp(a, "five");
  const thread = await s.read(a);
  assert.deepEqual(
    thread.messages.map((m) => m.text),
    ["one", "one done", "four", "four done", "five"],
  );
  // Both left before "four" was sent: their entries come before it, not among later messages.
  assert.deepEqual(
    thread.moves.map((m) => m.beforeMessageId),
    [thread.messages[2]!.id, thread.messages[2]!.id],
  );
});

test("a reply recorded after its thread's later tasks moved out comes after their moved-to entries", async (t) => {
  const s = await setup(t);
  // "one" is still running when the others leave; its reply comes after them.
  const one = await s.thread("one");
  const a = one.threadId;
  const two = await s.followUp(a, "two");
  await s.settle(two, "two done");
  const three = await s.followUp(a, "three");
  await s.settle(three, "three done");
  const b = (await s.thread("elsewhere")).threadId;
  for (const task of [two, three])
    await s.move(a, task.taskId, {
      revision: (await s.read(a)).context.revision,
      to: { threadId: b },
    });
  await s.settle(one, "one done");
  const thread = await s.read(a);
  assert.deepEqual(
    thread.messages.map((m) => m.text),
    ["one", "one done"],
  );
  assert.deepEqual(
    thread.moves.map((m) => m.beforeMessageId),
    [thread.messages[1]!.id, thread.messages[1]!.id],
  );
});

test("a created task's origin names the thread its source task is in now", async (t) => {
  const s = await setup(t);
  const source = await s.thread("Plan the trip");
  const turns = s.f.runtime.turns;
  assert.equal(
    s.f.runtime.createTask(source.turn, {
      key: "visa",
      title: "Check the visa rules",
      brief: "Find the rules.",
    }).success,
    true,
  );
  await until(() => s.f.runtime.turns === turns + 1);
  const created = s.f.db
    .prepare("SELECT taskId FROM task_origins WHERE sourceTaskId = ?")
    .get(source.taskId) as { taskId: string };
  const createdThread = (
    s.f.db
      .prepare("SELECT threadId FROM tasks WHERE id = ?")
      .get(created.taskId) as { threadId: string }
  ).threadId;
  s.f.runtime.complete(source.turn);
  await untilTaskWorkSettles(s.f, source.taskId);
  const b = await s.thread("Travel");
  await s.move(source.threadId, source.taskId, {
    revision: (await s.read(source.threadId)).context.revision,
    to: { threadId: b.threadId },
  });
  const { origin } = (await s.read(createdThread)).tasks[0]!;
  assert.deepEqual(
    [origin?.threadId, origin?.threadTitle],
    [b.threadId, "Travel"],
  );
});

test("titles a move shows are redacted, or null when they can't be shown, and an emptied thread is named by its earliest moved-out task", async (t) => {
  const s = await setup(t);
  const a1 = await s.thread("Pay SECRET-RENT first");
  await s.settle(a1, "Paid.");
  const a = a1.threadId;
  const a2 = await s.followUp(a, "Then the deposit");
  await s.settle(a2, "Done.");
  const b = await s.thread("Money");
  await s.settle(b, "Ok.");
  for (const task of [a1, a2]) {
    s.advance(minute);
    await s.move(a, task.taskId, {
      revision: (await s.read(a)).context.revision,
      to: { threadId: b.threadId },
    });
  }
  const read = (threadId: string, excluded: string[] | undefined) =>
    s.f.service.assistant
      .read(threadId, { exclusions: async () => excluded })
      .then((r) => r.thread);

  const redacted = await read(a, ["SECRET-RENT"]);
  assert.doesNotMatch(redacted.title, /SECRET-RENT/);
  assert.match(redacted.title, /^Pay .* first$/);
  assert.deepEqual(
    redacted.moves.map((m) => m.taskTitle),
    [redacted.title, "Then the deposit"],
  );
  const into = await read(b.threadId, ["SECRET-RENT"]);
  assert.deepEqual(
    into.moves.map((m) => [m.threadTitle, m.taskTitle]),
    [
      [redacted.title, redacted.title],
      [redacted.title, "Then the deposit"],
    ],
  );

  // Exclusions that can't be prepared show no title at all.
  const withheld = await read(a, undefined);
  assert.equal(withheld.title, "Untitled thread");
  assert.deepEqual(
    withheld.moves.map((m) => [m.threadTitle, m.taskTitle]),
    [
      [null, null],
      [null, null],
    ],
  );
});

test("Today reads a thread's newest reply by time, even when a moved-in task's older reply comes after it", async (t) => {
  const s = await setup(t);
  const a = await s.thread("Old subject");
  await s.settle(a, "Old reply");
  s.advance(10 * minute);
  const b = await s.thread("New subject");
  await s.settle(b, "New reply");
  await s.move(a.threadId, a.taskId, {
    revision: (await s.read(a.threadId)).context.revision,
    to: { threadId: b.threadId },
  });
  const { reading } = await s.f.service.assistant.today(s.access());
  assert.deepEqual(
    reading.map((r) => [r.threadId, r.text]),
    [[b.threadId, "New reply"]],
  );
});

test("the move route maps refusals to their statuses, replays with 200, and refuses other methods, cross-site requests and read-only credentials", async (t) => {
  const s = await setup(t);
  const web = await s.f.startWeb();
  const client = await sessionClient(web);
  const a1 = await s.thread("Plan the garden");
  await s.settle(a1, "Planted.");
  const a = a1.threadId;
  const b = await s.thread("Health");
  await s.settle(b, "Ok.");
  const path = (threadId: string, taskId: string) =>
    `/api/assistant/v1/threads/${threadId}/tasks/${taskId}/move`;
  const code = async (response: Response) => [
    response.status,
    ((await response.json()) as { error?: { code: string } }).error?.code,
  ];
  const { revision } = (await s.read(a)).context;
  const request = {
    commandId: randomUUID(),
    revision,
    to: { threadId: b.threadId },
  };
  const written = s.snapshot();

  for (const [body, target, expected] of [
    [{ ...request, extra: 1 }, path(a, a1.taskId), [400, "invalid-input"]],
    [
      { ...request, to: { threadId: a } },
      path(a, a1.taskId),
      [400, "invalid-input"],
    ],
    [request, path(a, randomUUID()), [404, "not-found"]],
    [
      { ...request, revision: revision + 1 },
      path(a, a1.taskId),
      [409, "conflict"],
    ],
  ] as const) {
    assert.deepEqual(await code(await client.post(target, body)), expected);
  }
  assert.deepEqual(await code(await client.get(path(a, a1.taskId))), [
    405,
    "method-not-allowed",
  ]);
  assert.deepEqual(
    await code(
      await client.post(path(a, a1.taskId), request, {
        origin: "http://evil.example",
      }),
    ),
    [403, "forbidden"],
  );
  assert.deepEqual(
    await code(
      await client.post(path(a, a1.taskId), request, {
        "x-csrf-token": "wrong",
      }),
    ),
    [403, "forbidden"],
  );
  const reader = s.f.service.credentials.issue({
    name: "reader",
    scope: "read",
  }).token;
  assert.deepEqual(
    await code(
      await fetch(`${web.origin}${path(a, a1.taskId)}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${reader}`,
        },
        body: JSON.stringify(request),
      }),
    ),
    [403, "insufficient-scope"],
  );
  assert.deepEqual(s.snapshot(), written);

  // A move answers 200 with the source thread; its replay answers the same.
  const moved = await client.post(path(a, a1.taskId), request);
  assert.equal(moved.status, 200);
  const body = await moved.json();
  assert.equal(body.thread.moves[0].threadId, b.threadId);
  const replay = await client.post(path(a, a1.taskId), request);
  assert.deepEqual([replay.status, await replay.json()], [200, body]);
});

test("replaying a moved task's start or follow-up returns the thread the command was sent to", async (t) => {
  const s = await setup(t);
  const started = { commandId: randomUUID(), text: "Started here" };
  const turn = s.f.runtime.turns + 1;
  const a = (await s.f.service.assistant.start(started, s.access())).response
    .thread.id;
  await until(() => s.f.runtime.turns === turn);
  const first = (await s.read(a)).tasks[0]!.id;
  await s.settle({ taskId: first, turn }, "Done.");
  const followed = { commandId: randomUUID(), text: "Followed up here" };
  const next = s.f.runtime.turns + 1;
  await s.f.service.assistant.followUp(a, followed, s.access());
  await until(() => s.f.runtime.turns === next);
  const second = (await s.read(a)).tasks[1]!.id;
  await s.settle({ taskId: second, turn: next }, "Done.");
  const b = await s.thread("Second home");
  await s.settle(b, "Ok.");
  const c = await s.thread("Third home");
  await s.settle(c, "Ok.");
  const move = async (from: string, taskId: string, to: string) =>
    s.move(from, taskId, {
      revision: (await s.read(from)).context.revision,
      to: { threadId: to },
    });
  await move(a, second, b.threadId);
  await move(b.threadId, second, c.threadId);
  await move(a, first, b.threadId);

  const replayed = await s.f.service.assistant.start(started, s.access());
  assert.deepEqual([replayed.created, replayed.response.thread.id], [false, a]);
  const again = await s.f.service.assistant.followUp(a, followed, s.access());
  assert.deepEqual([again.created, again.response.thread.id], [false, a]);
});

test("moved-to entries before the same message carry their tasks' positions, whatever order they moved in", async (t) => {
  const s = await setup(t);
  const one = await s.thread("one");
  await s.settle(one, "one done");
  const a = one.threadId;
  const tasks: { taskId: string; turn: number }[] = [];
  for (const text of ["two", "three", "four"]) {
    const task = await s.followUp(a, text);
    await s.settle(task, `${text} done`);
    tasks.push(task);
  }
  const b = (await s.thread("elsewhere")).threadId;
  for (const task of [tasks[1]!, tasks[0]!])
    await s.move(a, task.taskId, {
      revision: (await s.read(a)).context.revision,
      to: { threadId: b },
    });
  const thread = await s.read(a);
  const four = thread.messages.find((m) => m.text === "four")!.id;
  assert.deepEqual(
    thread.moves.map((m) => [m.taskTitle, m.beforeMessageId]),
    [
      ["three", four],
      ["two", four],
    ],
  );
  const [three, two] = thread.moves.map((m) => m.position!);
  assert.ok(two! < three!);
  assert.deepEqual(
    (await s.read(b)).moves.map((m) => m.position),
    [null, null],
  );
});

test("a task moved into a thread its last tasks left lands after their moved-to entries", async (t) => {
  const s = await setup(t);
  const one = await s.thread("one");
  await s.settle(one, "one done");
  const a = one.threadId;
  const two = await s.followUp(a, "two");
  await s.settle(two, "two done");
  const three = await s.followUp(a, "three");
  await s.settle(three, "three done");
  const b = (await s.thread("elsewhere")).threadId;
  for (const task of [two, three])
    await s.move(a, task.taskId, {
      revision: (await s.read(a)).context.revision,
      to: { threadId: b },
    });
  const incoming = await s.thread("incoming");
  await s.settle(incoming, "incoming done");
  await s.move(incoming.threadId, incoming.taskId, {
    revision: (await s.read(incoming.threadId)).context.revision,
    to: { threadId: a },
  });
  const thread = await s.read(a);
  const arrived = thread.messages.find((m) => m.text === "incoming")!.id;
  assert.deepEqual(
    thread.moves
      .filter((m) => m.direction === "out")
      .map((m) => m.beforeMessageId),
    [arrived, arrived],
  );
});

test("a move whose caller loses its authority inside the transaction writes nothing", async (t) => {
  const s = await setup(t);
  const a = await s.thread("Source");
  await s.settle(a, "Done.");
  const b = await s.thread("Destination");
  await s.settle(b, "Ok.");
  const written = s.snapshot();
  await assert.rejects(
    s.f.service.assistant.moveTask(
      a.threadId,
      a.taskId,
      {
        commandId: randomUUID(),
        revision: (await s.read(a.threadId)).context.revision,
        to: { threadId: b.threadId },
      },
      s.access(),
      () => {
        throw new ApiError(401, "unauthenticated");
      },
    ),
    refused(401, "unauthenticated"),
  );
  assert.deepEqual(s.snapshot(), written);
});
