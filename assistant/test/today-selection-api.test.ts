import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { type TestContext, test } from "node:test";
import { createFixture, sessionClient, until } from "./fixtures.js";

const hour = 60 * 60_000;

/** A service whose clock the test controls, and which records the threads Today reads. */
async function setup(t: TestContext) {
  let now = Date.parse("2026-12-14T09:00:00Z");
  const f = await createFixture(t, undefined, () => now);
  const { credential } = f.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
    apps: ["web"],
  });
  const { assistant } = f.service;
  const access = f.service.access();
  const read = t.mock.method(assistant, "read");
  const allowed = () => {};
  const command = (decision: { revision: number }) => ({
    commandId: randomUUID(),
    expectedRevision: decision.revision,
  });
  return {
    f,
    assistant,
    access,
    get now() {
      return now;
    },
    advance: (ms: number) => (now += ms),
    async ask(question: string, extra: Record<string, unknown> = {}) {
      const { response } = await assistant.askFromOutside(
        credential.id,
        { commandId: randomUUID(), question, ...extra },
        access,
        allowed,
      );
      return response.decision;
    },
    answer: (decision: { id: string; revision: number }) =>
      assistant.answer(
        decision.id,
        {
          ...command(decision),
          answers: { answer: { optionIds: [], text: "Yes." } },
        },
        access,
        allowed,
      ),
    dismiss: (decision: { id: string; revision: number }) =>
      assistant.dismiss(decision.id, command(decision), access, allowed),
    /** Today, and the ids of the threads it read to build it. */
    async today() {
      read.mock.resetCalls();
      const today = await assistant.today(access);
      return {
        ...today,
        read: read.mock.calls.map((call) => call.arguments[0]),
      };
    },
  };
}

test("an old open question stays in Today however many settled threads came after it", async (t) => {
  const s = await setup(t);
  const old = await s.ask("Still waiting?");
  s.advance(48 * hour);
  for (let i = 0; i < 20; i++) await s.dismiss(await s.ask(`Settled ${i}?`));

  const today = await s.today();
  assert.deepEqual(
    today.decisions.map((d) => d.id),
    [old.id],
  );
  assert.deepEqual(today.read, [old.threadId]);
});

test("a question settled over a day ago, or expired, does not have its thread read", async (t) => {
  const s = await setup(t);
  await s.answer(await s.ask("Answered?"));
  await s.dismiss(await s.ask("Dismissed?"));
  const withdrawn = await s.ask("Withdrawn?");
  s.f.db
    .prepare("UPDATE questions SET status = 'cancelled' WHERE id = ?")
    .run(withdrawn.id);
  await s.ask("Expired?", {
    expiresAt: new Date(s.now + hour).toISOString(),
  });
  s.advance(24 * hour);

  assert.deepEqual((await s.today()).read, []);
});

test("an answer from the last day has its thread read", async (t) => {
  const s = await setup(t);
  const decision = await s.ask("Ship it?");
  await s.answer(decision);
  s.advance(24 * hour - 1);

  const today = await s.today();
  assert.deepEqual(
    today.sent.map((d) => d.id),
    [decision.id],
  );
  assert.deepEqual(today.read, [decision.threadId]);
});

test("a failed reply has its thread read until it is marked done", async (t) => {
  const s = await setup(t);
  const decision = await s.ask("Ship it?", {
    source: {
      app: "web",
      url: "https://example.com/team",
      replyWebhook: "http://127.0.0.1:1/reply",
    },
  });
  // No delivery runs, so nothing overwrites the failure written below.
  t.mock.method(s.f.service.replies, "deliver", async () => {});
  await s.dismiss(decision);
  s.f.db
    .prepare(
      "UPDATE replies SET status = 'failed', failedAt = ?, failure = 'refused'",
    )
    .run(s.now);
  s.advance(48 * hour);

  const today = await s.today();
  assert.deepEqual(
    today.undelivered.map((d) => d.id),
    [decision.id],
  );
  assert.deepEqual(today.read, [decision.threadId]);

  await s.assistant.acknowledgeReply(decision.id, s.access, () => {});
  assert.deepEqual((await s.today()).read, []);
});

test("a thread with an agent message is read for the reading list", async (t) => {
  const s = await setup(t);
  const client = await sessionClient(await s.f.startWeb());
  await client.post("/api/assistant/v1/threads", {
    commandId: randomUUID(),
    text: "Find a hotel",
  });
  await until(() => s.f.runtime.turns === 1);
  s.f.runtime.reply(1, "The Station Hotel has a room.");
  await until(
    () =>
      !!s.f.db.prepare("SELECT 1 FROM messages WHERE author = 'agent'").get(),
  );
  s.advance(48 * hour);

  const today = await s.today();
  assert.equal(today.reading.length, 1);
  assert.deepEqual(today.read, [today.reading[0]!.threadId]);
});

test("a snoozed and an archived thread with an open question are read", async (t) => {
  const s = await setup(t);
  const snoozed = await s.ask("Snoozed?");
  const archived = await s.ask("Archived?");
  await s.assistant.threadCommand(
    snoozed.threadId,
    "snooze",
    { commandId: randomUUID(), until: s.now + hour },
    s.access,
    () => {},
  );
  await s.assistant.threadCommand(
    archived.threadId,
    "archive",
    { commandId: randomUUID() },
    s.access,
    () => {},
  );

  const today = await s.today();
  assert.deepEqual(
    today.snoozed.map((entry) => entry.decision.id),
    [snoozed.id],
  );
  assert.deepEqual(
    today.decisions.map((d) => d.id),
    [archived.id],
  );
  assert.deepEqual(today.read, [snoozed.threadId, archived.threadId]);
});
