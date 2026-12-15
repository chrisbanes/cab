import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  createFixture,
  type Fixture,
  runsOf,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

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

/** A thread whose first turn has started; returns its task. */
async function started(fixture: Fixture, text = "Plan the trip") {
  const { response } = await fixture.service.assistant.start(
    { commandId: randomUUID(), text },
    fixture.service.access(),
  );
  const taskId = response.thread.tasks[0]!.id;
  await until(() => fixture.runtime.turns === 1);
  return taskId;
}

function question(fixture: Fixture, where: string, value: string) {
  return {
    ...(fixture.db
      .prepare(
        `SELECT id, status, dismissedAt, revision FROM questions WHERE ${where} = ?`,
      )
      .get(value) as {
      id: string;
      status: string;
      dismissedAt: number | null;
      revision: number;
    }),
  };
}

test("agent text is redacted as it is captured, so no stored reply holds a private value", async (t) => {
  const fixture = await createFixture(t);
  await fixture.secret("vault-7731-alpha");
  const taskId = await started(fixture);
  fixture.runtime.reply(1, "The door code is vault-7731-alpha.");
  await untilTaskWorkSettles(fixture, taskId);
  const stored = [
    ...(fixture.db.prepare("SELECT text FROM run_items").all() as {
      text: string;
    }[]),
    ...(fixture.db
      .prepare("SELECT text FROM messages WHERE author = 'agent'")
      .all() as { text: string }[]),
  ].map((row) => row.text);
  assert.deepEqual(stored, [
    "The door code is [redacted].",
    "The door code is [redacted].",
  ]);
});

test("a retransmitted native request is one decision, and its answer reaches every waiting request", async (t) => {
  const fixture = await createFixture(t);
  await started(fixture);
  const first = fixture.runtime.native(1, seat, "item-1");
  const again = fixture.runtime.native(1, seat, "item-1");
  const rows = fixture.db
    .prepare("SELECT id FROM questions WHERE kind = 'native'")
    .all() as { id: string }[];
  assert.equal(rows.length, 1);
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { seat: { optionIds: ["0"], text: "" } },
    },
    fixture.service.access(),
    () => {},
  );
  const expected = { seat: { answers: ["Window"] } };
  assert.deepEqual(await first, expected);
  assert.deepEqual(await again, expected);
});

test("dismissing a native decision lets its turn go on without an answer", async (t) => {
  const fixture = await createFixture(t);
  await started(fixture);
  const waiting = fixture.runtime.native(1, seat, "item-1");
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  const dismissed = await fixture.service.assistant.dismiss(
    open.id,
    { commandId: randomUUID(), expectedRevision: open.revision },
    fixture.service.access(),
    () => {},
  );
  assert.equal(dismissed.decision.status, "dismissed");
  assert.ok((await waiting) instanceof Error);
  assert.equal(question(fixture, "id", open.id).status, "open");
});

test("a native request the runtime resolved itself is withdrawn and releases its turn", async (t) => {
  const fixture = await createFixture(t);
  await started(fixture);
  const waiting = fixture.runtime.native(1, seat, "item-1");
  const { id } = question(fixture, "requestItemId", "item-1");
  fixture.runtime.nativeResolved(1, "item-1");
  assert.ok((await waiting) instanceof Error);
  assert.equal(question(fixture, "id", id).status, "cancelled");
  const thread = (
    await fixture.service.assistant.read(
      (
        fixture.db.prepare("SELECT threadId FROM tasks").get() as {
          threadId: string;
        }
      ).threadId,
      fixture.service.access(),
    )
  ).thread;
  assert.equal(thread.decisions[0]?.status, "withdrawn");
});

test("an answer whose run failed before its turn started reaches the agent at the next start, without retrying in a loop", async (t) => {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  assert.equal(
    fixture.runtime.ask(1, { question: "Which train should I take?" }).success,
    true,
  );
  fixture.runtime.reply(1, "One question first.");
  await untilTaskWorkSettles(fixture, taskId);
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  fixture.runtime.refuseNext = true;
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    fixture.service.access(),
    () => {},
  );
  await untilTaskWorkSettles(fixture, taskId);
  assert.equal(runsOf(fixture, taskId).length, 2);
  assert.equal(fixture.runtime.turns, 1);
  // The periodic check leaves it to the next start, so a failing run is not retried every sweep.
  fixture.service.runner.sweep();
  await new Promise((settle) => setTimeout(settle, 50));
  assert.equal(runsOf(fixture, taskId).length, 2);

  await fixture.reopen();
  await until(() => fixture.runtime.turns === 2);
  assert.match(fixture.runtime.prompts[1] ?? "", /The 9:15/);
  assert.equal(runsOf(fixture, taskId).length, 3);
});

/** Two answers, the second arriving while a run that then fails before dispatch is held. */
async function answersAroundPreDispatchFailure(
  t: Parameters<typeof createFixture>[0],
  followUpRefused: boolean,
) {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  fixture.runtime.ask(1, { question: "Which train should I take?" });
  fixture.runtime.ask(1, { question: "Which hotel should I book?" });
  fixture.runtime.reply(1, "Two questions first.");
  await untilTaskWorkSettles(fixture, taskId);
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions;
  assert.equal(open.length, 2);
  const answer = (decision: (typeof open)[number], text: string) =>
    fixture.service.assistant.answer(
      decision.id,
      {
        commandId: randomUUID(),
        expectedRevision: decision.revision,
        answers: { answer: { optionIds: [], text } },
      },
      fixture.service.access(),
      () => {},
    );
  let held = false;
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  fixture.runtime.beforeDispatch = async () => {
    held = true;
    await gate;
    fixture.runtime.refuseNext = followUpRefused;
    throw new Error("Runtime could not start");
  };
  try {
    await answer(open[0]!, "The 9:15");
    await until(() => held);
    await answer(open[1]!, "The Grand");
  } finally {
    release();
  }
  await until(() => runsOf(fixture, taskId).length === 3);
  // A follow-up that starts stays running until its turn ends.
  if (followUpRefused) await untilTaskWorkSettles(fixture, taskId);
  return { fixture, taskId };
}

test("an answer that arrived during a run that failed before dispatch reaches the agent at a later run without a restart", async (t) => {
  const { fixture, taskId } = await answersAroundPreDispatchFailure(t, false);
  await until(() => fixture.runtime.turns === 2);
  assert.match(fixture.runtime.prompts[1] ?? "", /The 9:15/);
  assert.match(fixture.runtime.prompts[1] ?? "", /The Grand/);
  assert.equal(runsOf(fixture, taskId).length, 3);
});

test("answers carried only by runs that failed before dispatch schedule no further run", async (t) => {
  const { fixture, taskId } = await answersAroundPreDispatchFailure(t, true);
  assert.equal(runsOf(fixture, taskId).length, 3);
  assert.equal(fixture.runtime.turns, 1);
});

test("a secret rotated away mid-turn is still redacted from that turn's text", async (t) => {
  const fixture = await createFixture(t);
  await fixture.secret("vault-7731-alpha");
  const taskId = await started(fixture);
  await fixture.secret("vault-8842-beta");
  fixture.runtime.reply(
    1,
    "Old code vault-7731-alpha, new code vault-8842-beta.",
  );
  await untilTaskWorkSettles(fixture, taskId);
  assert.deepEqual(
    fixture.db
      .prepare("SELECT text FROM run_items")
      .all()
      .map((row) => ({ ...row })),
    [{ text: "Old code [redacted], new code [redacted]." }],
  );
});

test("a native request retransmitted with a different question keeps the first one and its answer", async (t) => {
  const fixture = await createFixture(t);
  await started(fixture);
  const options = [
    { label: "Window", description: "Sit by the window" },
    { label: "Aisle", description: "Sit by the aisle" },
  ];
  const first = fixture.runtime.native(1, [{ ...seat[0]!, options }], "item-1");
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { seat: { optionIds: ["0"], text: "" } },
    },
    fixture.service.access(),
    () => {},
  );
  assert.deepEqual(await first, { seat: { answers: ["Window"] } });
  const changed = await fixture.runtime.native(
    1,
    [{ ...seat[0]!, options: [...options].reverse() }],
    "item-1",
  );
  assert.deepEqual(changed, { seat: { answers: ["Window"] } });
  const stored = fixture.db
    .prepare("SELECT request FROM questions WHERE requestItemId = 'item-1'")
    .all() as { request: string }[];
  assert.equal(stored.length, 1);
  assert.equal(JSON.parse(stored[0]!.request)[0].options[0].label, "Window");
});

test("an answer whose run lost its turn/start reply is not delivered again", async (t) => {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  fixture.runtime.ask(1, { question: "Which train should I take?" });
  fixture.runtime.reply(1, "One question first.");
  await untilTaskWorkSettles(fixture, taskId);
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  fixture.runtime.loseNext = true;
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    fixture.service.access(),
    () => {},
  );
  await untilTaskWorkSettles(fixture, taskId);
  const states = () =>
    (
      fixture.db
        .prepare("SELECT state FROM runs WHERE taskId = ? ORDER BY rowid")
        .all(taskId) as { state: string }[]
    ).map((row) => row.state);
  assert.deepEqual(states(), ["done", "failed"]);

  await fixture.reopen();
  await untilTaskWorkSettles(fixture, taskId);
  assert.deepEqual(states(), ["done", "failed"]);
  assert.equal(fixture.runtime.turns, 1);
});

test("a stored answer that no longer parses withholds only its decision", async (t) => {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  fixture.runtime.ask(1, { question: "Which train should I take?" });
  fixture.runtime.ask(1, { question: "Which hotel?" });
  fixture.runtime.reply(1, "Two questions first.");
  await untilTaskWorkSettles(fixture, taskId);
  const [train, hotel] = (
    await fixture.service.assistant.today(fixture.service.access())
  ).decisions;
  assert.ok(train && hotel);
  await fixture.service.assistant.answer(
    train.id,
    {
      commandId: randomUUID(),
      expectedRevision: train.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    fixture.service.access(),
    () => {},
  );
  fixture.db
    .prepare("UPDATE questions SET answers = ? WHERE id = ?")
    .run(JSON.stringify({ answer: "not an answer" }), train.id);
  const today = await fixture.service.assistant.today(fixture.service.access());
  assert.deepEqual(
    today.decisions.map((d) => d.id),
    [hotel.id],
  );
  const { threadId } = fixture.db
    .prepare("SELECT threadId FROM tasks WHERE id = ?")
    .get(taskId) as { threadId: string };
  const { thread } = await fixture.service.assistant.read(
    threadId,
    fixture.service.access(),
  );
  const withheld = thread.decisions.find((d) => d.id === train.id);
  assert.equal(withheld?.status, "answered");
  assert.equal(withheld?.answers, null);
  assert.ok(thread.decisions.find((d) => d.id === hotel.id)?.form);
});

test("answers to two questions with the same label reach the agent told apart by their descriptions", async (t) => {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  const city = (id: string, description: string) => ({
    id,
    kind: "free-text" as const,
    label: "Book the hotel?",
    description,
    required: true,
    minLength: 1,
  });
  assert.equal(
    fixture.runtime.ask(1, {
      form: {
        version: 1,
        questions: [city("bath", "Bath"), city("bristol", "Bristol")],
      },
    }).success,
    true,
  );
  fixture.runtime.reply(1, "Two hotels to confirm.");
  await untilTaskWorkSettles(fixture, taskId);
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: {
        bath: { optionIds: [], text: "yes" },
        bristol: { optionIds: [], text: "no" },
      },
    },
    fixture.service.access(),
    () => {},
  );
  await until(() => fixture.runtime.turns === 2);
  assert.match(
    fixture.runtime.prompts[1] ?? "",
    /Question: Book the hotel\?\nContext: Bath\nAnswer: yes\n\nQuestion: Book the hotel\?\nContext: Bristol\nAnswer: no/,
  );
});

test("an answer names the chosen option's id, so options with the same label read apart", async (t) => {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  assert.equal(
    fixture.runtime.ask(1, {
      form: {
        version: 1,
        questions: [
          {
            id: "departure",
            kind: "single-choice",
            label: "Which departure?",
            required: true,
            customAllowed: false,
            options: [
              { id: "bath", label: "09:15", description: "from Bath Spa" },
              {
                id: "bristol",
                label: "09:15",
                description: "from Bristol Temple Meads",
              },
            ],
          },
        ],
      },
    }).success,
    true,
  );
  fixture.runtime.reply(1, "One departure to pick.");
  await untilTaskWorkSettles(fixture, taskId);
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { departure: { optionIds: ["bath"], text: "" } },
    },
    fixture.service.access(),
    () => {},
  );
  await until(() => fixture.runtime.turns === 2);
  assert.match(
    fixture.runtime.prompts[1] ?? "",
    /Question: Which departure\?\nAnswer: 09:15 \[bath: from Bath Spa\]$/,
  );
});

test("a question holding a secret rotated away mid-turn is withheld from every read and can only be dismissed", async (t) => {
  const fixture = await createFixture(t);
  await fixture.secret("vault-7731-alpha");
  const taskId = await started(fixture);
  await fixture.secret("vault-8842-beta");
  assert.equal(
    fixture.runtime.ask(1, {
      question: "Use the door code?",
      context: "The code is vault-7731-alpha.",
    }).success,
    true,
  );
  const waiting = fixture.runtime.native(
    1,
    [{ ...seat[0]!, question: "Seat near vault-7731-alpha?" }],
    "item-1",
  );
  const access = fixture.service.access();
  const today = await fixture.service.assistant.today(access);
  const { threadId } = fixture.db
    .prepare("SELECT threadId FROM tasks WHERE id = ?")
    .get(taskId) as { threadId: string };
  const { thread } = await fixture.service.assistant.read(threadId, access);
  assert.doesNotMatch(JSON.stringify([today, thread]), /vault-7731-alpha/);
  assert.equal(thread.decisions.length, 2);
  for (const decision of thread.decisions) {
    assert.equal(decision.status, "open");
    assert.equal(decision.form, null);
    assert.equal(decision.question, null);
  }
  const [plain, native] = thread.decisions;
  await assert.rejects(
    fixture.service.assistant.answer(
      plain!.id,
      {
        commandId: randomUUID(),
        expectedRevision: plain!.revision,
        answers: { answer: { optionIds: [], text: "yes" } },
      },
      access,
      () => {},
    ),
    { status: 403 },
  );
  for (const decision of [plain!, native!])
    assert.equal(
      (
        await fixture.service.assistant.dismiss(
          decision.id,
          { commandId: randomUUID(), expectedRevision: decision.revision },
          access,
          () => {},
        )
      ).decision.status,
      "dismissed",
    );
  assert.ok((await waiting) instanceof Error);
});

test("a task keeps the agent its session started on when the configured agent changes", async (t) => {
  const fixture = await createFixture(t, {
    agent: { runtime: "claude", model: "first", instructions: "Be brief." },
  });
  const taskId = await started(fixture);
  fixture.runtime.ask(1, { question: "Which train should I take?" });
  fixture.runtime.reply(1, "One question first.");
  await untilTaskWorkSettles(fixture, taskId);
  await fixture.configure({
    agent: { runtime: "codex", model: "second", instructions: "Be thorough." },
  });
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    fixture.service.access(),
    () => {},
  );
  await until(() => fixture.runtime.turns === 2);
  // The service creates each runtime once, so a turn on another runtime adds its name.
  assert.deepEqual(fixture.runtime.selected, ["claude"]);
  assert.deepEqual(fixture.runtime.turn(2).input.agent, {
    runtime: "claude",
    model: "first",
    instructions: "Be brief.",
  });
  assert.equal(
    fixture.runtime.turn(2).input.sessionId,
    fixture.runtime.turn(1).sessionId,
  );

  await fixture.service.assistant.start(
    { commandId: randomUUID(), text: "Book a table" },
    fixture.service.access(),
  );
  await until(() => fixture.runtime.turns === 3);
  assert.deepEqual(fixture.runtime.selected, ["claude", "codex"]);
  assert.deepEqual(fixture.runtime.turn(3).input.agent, {
    runtime: "codex",
    model: "second",
    instructions: "Be thorough.",
  });
});

test("with no agent configured, a started task gets its answers on its stored agent and a new task waits", async (t) => {
  const fixture = await createFixture(t, {
    agent: { runtime: "claude", model: "first", instructions: "Be brief." },
  });
  const taskId = await started(fixture);
  fixture.runtime.ask(1, { question: "Which train should I take?" });
  fixture.runtime.reply(1, "One question first.");
  await untilTaskWorkSettles(fixture, taskId);
  await fixture.configure({});
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    fixture.service.access(),
    () => {},
  );
  await until(() => fixture.runtime.turns === 2);
  assert.deepEqual(fixture.runtime.turn(2).input.agent, {
    runtime: "claude",
    model: "first",
    instructions: "Be brief.",
  });
  assert.match(fixture.runtime.prompts[1] ?? "", /The 9:15/);
  fixture.runtime.complete(2);

  const { response } = await fixture.service.assistant.start(
    { commandId: randomUUID(), text: "Book a table" },
    fixture.service.access(),
  );
  const waiting = response.thread.tasks[0]!.id;
  assert.equal(runsOf(fixture, waiting).length, 0);
  assert.equal(fixture.runtime.turns, 2);
});

test("a started task owed an answer runs on its stored agent once config.json is valid, never while it is invalid", async (t) => {
  const fixture = await createFixture(t);
  const taskId = await started(fixture);
  fixture.runtime.ask(1, { question: "Which train should I take?" });
  fixture.runtime.reply(1, "One question first.");
  await untilTaskWorkSettles(fixture, taskId);
  await fixture.reopen({ recover: false });
  const open = (await fixture.service.assistant.today(fixture.service.access()))
    .decisions[0];
  assert.ok(open);
  await fixture.service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    fixture.service.access(),
    () => {},
  );
  await writeFile(join(fixture.dataDir, "config.json"), "{ not json");
  fixture.service.start();
  assert.equal(runsOf(fixture, taskId).length, 1);
  assert.equal(fixture.runtime.turns, 1);
  await fixture.configure({});
  await fixture.reopen();
  await until(() => fixture.runtime.turns === 2);
  assert.match(fixture.runtime.prompts[1] ?? "", /The 9:15/);
});

/** Starts a thread whose task cannot run yet, then makes `config` valid and sweeps. */
async function startsOnceConfigured(
  fixture: Fixture,
  configure: () => Promise<void>,
) {
  const { response } = await fixture.service.assistant.start(
    { commandId: randomUUID(), text: "Book a table" },
    fixture.service.access(),
  );
  const taskId = response.thread.tasks[0]!.id;
  assert.equal(response.thread.tasks[0]!.status, "waiting");
  fixture.service.runner.sweep();
  assert.deepEqual(runsOf(fixture, taskId), []);
  await configure();
  fixture.service.runner.sweep();
  await until(() => fixture.runtime.turns === 1);
  assert.match(fixture.runtime.prompts[0] ?? "", /Book a table$/);
  assert.equal(runsOf(fixture, taskId).length, 1);
  assert.ok(
    (
      fixture.db
        .prepare("SELECT dispatchedAt FROM runs WHERE taskId = ?")
        .get(taskId) as { dispatchedAt: number | null }
    ).dispatchedAt,
  );
  // A task with a run in flight, or whose first run happened, gets no second one.
  fixture.service.runner.sweep();
  fixture.runtime.reply(1, "Booked.");
  await untilTaskWorkSettles(fixture, taskId);
  fixture.service.runner.sweep();
  assert.equal(runsOf(fixture, taskId).length, 1);
}

test("a task started while no agent is configured starts once one is, without a restart", async (t) => {
  const fixture = await createFixture(t, {});
  await startsOnceConfigured(fixture, () =>
    fixture.configure({ agent: { runtime: "claude" } }),
  );
});

test("a task started while config.json is invalid starts once it is valid, without a restart", async (t) => {
  const fixture = await createFixture(t);
  await writeFile(join(fixture.dataDir, "config.json"), "{ not json");
  await startsOnceConfigured(fixture, () =>
    fixture.configure({ agent: { runtime: "claude" } }),
  );
});
