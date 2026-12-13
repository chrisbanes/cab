import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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

  await fixture.reopen();
  await until(() => fixture.runtime.turns === 2);
  assert.match(fixture.runtime.prompts[1] ?? "", /The 9:15/);
  assert.equal(runsOf(fixture, taskId).length, 3);
});
