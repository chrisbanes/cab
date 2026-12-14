import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  type AssistantThread,
  assistantThreadResponseSchema,
} from "../server/contracts.js";
import {
  createFixture,
  type Fixture,
  runsOf,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const threads = "/api/assistant/v1/threads";
const messagesOf = (threadId: string) => `${threads}/${threadId}/messages`;
type Client = Awaited<ReturnType<typeof sessionClient>>;

async function shown(response: Response): Promise<AssistantThread> {
  assert.ok(
    response.status === 200 || response.status === 201,
    `status ${response.status}`,
  );
  return assistantThreadResponseSchema.parse(await response.json()).thread;
}

async function code(response: Response) {
  return [
    response.status,
    ((await response.json()) as { error: { code: string } }).error.code,
  ] as const;
}

const read = async (client: Client, threadId: string) =>
  shown(await client.get(`${threads}/${threadId}`));

const statuses = (thread: AssistantThread) =>
  thread.tasks.map((task) => task.status);

/** Rows a message writes, to show a refused or replayed one wrote nothing. */
function counts(f: Fixture) {
  const count = (table: string) =>
    Number(
      (
        f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
          n: number;
        }
      ).n,
    );
  return {
    threads: count("threads"),
    messages: count("messages"),
    tasks: count("tasks"),
    runs: count("runs"),
    links: count("context_links"),
  };
}

/** The own thread's quoted line in a run's context block. */
function earlierMessages(prompt: string, threadId: string) {
  const line = prompt
    .split("\n")
    .find((l) => l.startsWith(`{"threadId":"${threadId}"`));
  assert.ok(line, "the run quotes its thread's earlier messages");
  return JSON.parse(line) as {
    threadId: string;
    lifetime?: string;
    messagesNewestFirst: { author: string; text: string }[];
    omittedOlderMessages: number;
  };
}

/** A writer's bearer credential, for a client other than the browser. */
function bearer(f: Fixture, origin: string, scope: "read" | "read-write") {
  const { token } = f.service.credentials.issue({ name: scope, scope });
  return (path: string, body: unknown) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
}

test("a thread's tasks progress on their own, an answer resumes only its task, and a follow-up after completion keeps the history, across a restart", async (t) => {
  const f = await createFixture(t);
  let web = await f.startWeb();
  let client = await sessionClient(web);

  // The hotel task asks a question and waits for it.
  const hotel = await shown(
    await client.post(threads, {
      commandId: randomUUID(),
      text: "Find a hotel in Lisbon",
    }),
  );
  const hotelTask = hotel.tasks[0]!.id;
  await until(() => f.runtime.turns === 1);
  assert.equal(
    f.runtime.ask(1, { question: "What's your nightly budget?" }).success,
    true,
  );
  f.runtime.reply(1, "I need your budget first.");
  await untilTaskWorkSettles(f, hotelTask);
  assert.deepEqual(statuses(await read(client, hotel.id)), ["waiting"]);

  // A follow-up from another client starts its own task with a fresh session.
  const write = bearer(f, web.origin, "read-write");
  const followed = await write(messagesOf(hotel.id), {
    commandId: randomUUID(),
    text: "Research flights from London",
  });
  assert.equal(followed.status, 201);
  const withFlights = await shown(followed);
  assert.equal(withFlights.tasks.length, 2);
  const flightsTask = withFlights.tasks[1]!.id;
  assert.deepEqual(
    withFlights.messages.map((m) => [m.author, m.taskId]),
    [
      ["operator", hotelTask],
      ["agent", hotelTask],
      ["operator", flightsTask],
    ],
  );
  await until(() => f.runtime.turns === 2);
  assert.equal(f.runtime.turn(2).input.sessionId, null);
  assert.ok(f.runtime.turn(2).input.workspace.endsWith(flightsTask));
  assert.match(
    f.runtime.prompts[1]!,
    /Threads: only this request's own thread is available; its earlier messages are quoted/,
  );
  assert.deepEqual(earlierMessages(f.runtime.prompts[1]!, hotel.id), {
    threadId: hotel.id,
    messagesNewestFirst: [
      { author: "agent", text: "I need your budget first." },
      { author: "operator", text: "Find a hotel in Lisbon" },
    ],
    omittedOlderMessages: 0,
  });
  assert.ok(f.runtime.prompts[1]!.endsWith("\n\nResearch flights from London"));
  // The waiting hotel task neither holds the flights task nor takes its status.
  assert.deepEqual(statuses(await read(client, hotel.id)), [
    "waiting",
    "running",
  ]);
  f.runtime.reply(2, "BA500 at 9am is cheapest.");
  await untilTaskWorkSettles(f, flightsTask);
  const settled = await read(client, hotel.id);
  assert.deepEqual(statuses(settled), ["waiting", "done"]);

  // A restart keeps statuses, messages and decisions, and starts no run.
  await f.reopen();
  web = await f.startWeb();
  client = await sessionClient(web);
  const restarted = await read(client, hotel.id);
  assert.deepEqual(statuses(restarted), ["waiting", "done"]);
  assert.deepEqual(restarted.messages, settled.messages);
  assert.deepEqual(restarted.decisions, settled.decisions);
  assert.equal(f.runtime.turns, 2);

  // Answering resumes only the hotel task, on its own session.
  const [question] = restarted.decisions;
  assert.equal(question?.taskId, hotelTask);
  const answered = await client.post(
    `/api/assistant/v1/decisions/${question!.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: question!.revision,
      answers: { answer: { optionIds: [], text: "150 a night" } },
    },
  );
  assert.equal(answered.status, 200);
  await until(() => f.runtime.turns === 3);
  assert.equal(f.runtime.turn(3).input.sessionId, f.runtime.turn(1).sessionId);
  assert.ok(f.runtime.turn(3).input.workspace.endsWith(hotelTask));
  assert.match(f.runtime.prompts[2]!, /150 a night/);
  assert.equal(runsOf(f, flightsTask).length, 1);
  assert.deepEqual(statuses(await read(client, hotel.id)), ["running", "done"]);
  f.runtime.reply(3, "Hotel Avenida has a room at 140.");
  await untilTaskWorkSettles(f, hotelTask);
  assert.deepEqual(statuses(await read(client, hotel.id)), ["done", "done"]);

  // A follow-up after both finished: a new task and session, the history kept.
  const later = await shown(
    await client.post(messagesOf(hotel.id), {
      commandId: randomUUID(),
      text: "Book a dinner near the hotel",
    }),
  );
  const dinnerTask = later.tasks[2]!.id;
  await until(() => f.runtime.turns === 4);
  assert.equal(f.runtime.turn(4).input.sessionId, null);
  assert.deepEqual(
    earlierMessages(f.runtime.prompts[3]!, hotel.id).messagesNewestFirst.map(
      (m) => m.text,
    ),
    [
      "Hotel Avenida has a room at 140.",
      "BA500 at 9am is cheapest.",
      "Research flights from London",
      "I need your budget first.",
      "Find a hotel in Lisbon",
    ],
  );
  assert.deepEqual(statuses(later), ["done", "done", "running"]);
  assert.deepEqual(
    later.messages.map((m) => [m.author, m.text, m.taskId]),
    [
      ["operator", "Find a hotel in Lisbon", hotelTask],
      ["agent", "I need your budget first.", hotelTask],
      ["operator", "Research flights from London", flightsTask],
      ["agent", "BA500 at 9am is cheapest.", flightsTask],
      ["agent", "Hotel Avenida has a room at 140.", hotelTask],
      ["operator", "Book a dinner near the hotel", dinnerTask],
    ],
  );
  assert.deepEqual(
    later.decisions.map((d) => [d.taskId, d.status, d.answers]),
    [
      [
        hotelTask,
        "answered",
        { answer: { optionIds: [], text: "150 a night" } },
      ],
    ],
  );
  assert.deepEqual(
    later.tasks.map((task) => task.runs.length),
    [2, 1, 1],
  );
});

test("a follow-up sent twice adds one task and run; a reused command, an unknown thread and an unauthorized caller add nothing", async (t) => {
  const f = await createFixture(t);
  const web = await f.startWeb();
  const client = await sessionClient(web);
  const budget = await shown(
    await client.post(threads, {
      commandId: randomUUID(),
      text: "Household budget",
    }),
  );
  const startId = randomUUID();
  const trip = await shown(
    await client.post(threads, { commandId: startId, text: "Plan the trip" }),
  );
  await until(() => f.runtime.turns === 2);

  // Concurrent duplicates, then a replay: one task, one message, one run.
  const commandId = randomUUID();
  const body = {
    commandId,
    text: "Check the trains",
    context: [{ threadId: budget.id, lifetime: "request" }],
  };
  const [first, second] = await Promise.all([
    client.post(messagesOf(trip.id), body),
    client.post(messagesOf(trip.id), body),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 201]);
  const [a, b] = [await shown(first), await shown(second)];
  assert.deepEqual(a, b);
  const replay = await client.post(messagesOf(trip.id), body);
  assert.equal(replay.status, 200);
  assert.deepEqual((await shown(replay)).tasks, a.tasks);
  const trainTask = a.tasks[1]!.id;
  // A request link given with the message binds to the task it starts.
  assert.deepEqual(
    a.context.links.map((l) => [l.threadId, l.lifetime, l.taskId]),
    [[budget.id, "request", trainTask]],
  );
  await until(() => f.runtime.turns === 3);
  await delay(50);
  assert.equal(f.runtime.turns, 3);
  assert.equal(runsOf(f, trainTask).length, 1);
  const before = counts(f);

  // Refused without writing anything.
  for (const [response, expected] of [
    [
      await client.post(messagesOf(trip.id), { ...body, text: "Other text" }),
      [409, "conflict"],
    ],
    [
      await client.post(messagesOf(budget.id), {
        commandId,
        text: "Check the trains",
      }),
      [409, "conflict"],
    ],
    [
      await client.post(messagesOf(trip.id), {
        commandId: startId,
        text: "Plan the trip",
      }),
      [409, "conflict"],
    ],
    [
      await client.post(messagesOf(randomUUID()), {
        commandId: randomUUID(),
        text: "Nowhere",
      }),
      [404, "not-found"],
    ],
    [
      await client.post(messagesOf(trip.id), {
        commandId: randomUUID(),
        text: "Link myself",
        context: [{ threadId: trip.id, lifetime: "thread" }],
      }),
      [400, "invalid-input"],
    ],
    [
      await bearer(
        f,
        web.origin,
        "read",
      )(messagesOf(trip.id), {
        commandId: randomUUID(),
        text: "Read only",
      }),
      [403, "insufficient-scope"],
    ],
    [
      await fetch(`${web.origin}${messagesOf(trip.id)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ commandId: randomUUID(), text: "Anonymous" }),
      }),
      [401, "unauthenticated"],
    ],
  ] as const)
    assert.deepEqual(await code(response), expected);

  // A command id another command used conflicts too.
  const linkId = randomUUID();
  assert.equal(
    (
      await client.post(`${threads}/${budget.id}/context-links`, {
        commandId: linkId,
        threadId: trip.id,
        lifetime: "thread",
      })
    ).status,
    201,
  );
  assert.deepEqual(
    await code(
      await client.post(messagesOf(trip.id), {
        commandId: linkId,
        text: "Reused",
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(counts(f), { ...before, links: before.links + 1 });
});

test("thread messages wait for recovery, so the replies it records come first, in the order their runs finished", async (t) => {
  const f = await createFixture(t);
  let client = await sessionClient(await f.startWeb());
  const hotel = await shown(
    await client.post(threads, {
      commandId: randomUUID(),
      text: "Find a hotel",
    }),
  );
  await until(() => f.runtime.turns === 1);
  const flights = await shown(
    await client.post(messagesOf(hotel.id), {
      commandId: randomUUID(),
      text: "Find flights",
    }),
  );
  await until(() => f.runtime.turns === 2);
  f.runtime.reply(1, "Hotel found.");
  f.runtime.reply(2, "Flights found.");
  const [hotelTask, flightsTask] = flights.tasks.map((task) => task.id);
  await untilTaskWorkSettles(f, hotelTask!);
  await untilTaskWorkSettles(f, flightsTask!);
  // As if the service stopped before recording either reply, the flights run finishing first.
  f.db.prepare("DELETE FROM messages WHERE author = 'agent'").run();
  const [hotelRun] = runsOf(f, hotelTask!);
  const [flightsRun] = runsOf(f, flightsTask!);
  f.db
    .prepare("UPDATE runs SET finishedAt = ? WHERE id = ?")
    .run(2_000_000_000_000, hotelRun!);
  f.db
    .prepare("UPDATE runs SET finishedAt = ? WHERE id = ?")
    .run(1_000_000_000_000, flightsRun!);

  // Open but not yet recovered: messages are refused and nothing is recorded.
  await f.reopen({ recover: false });
  client = await sessionClient(await f.startWeb());
  const before = counts(f);
  const commandId = randomUUID();
  const next = { commandId, text: "Book both" };
  assert.deepEqual(await code(await client.post(messagesOf(hotel.id), next)), [
    503,
    "unavailable",
  ]);
  assert.deepEqual(
    await code(
      await client.post(threads, { commandId: randomUUID(), text: "Other" }),
    ),
    [503, "unavailable"],
  );
  assert.deepEqual(counts(f), before);

  f.service.start();
  const booked = await shown(await client.post(messagesOf(hotel.id), next));
  assert.deepEqual(
    booked.messages.map((m) => [m.author, m.text]),
    [
      ["operator", "Find a hotel"],
      ["operator", "Find flights"],
      ["agent", "Flights found."],
      ["agent", "Hotel found."],
      ["operator", "Book both"],
    ],
  );
});

test("a recovery that fails leaves thread messages refused, and one that succeeds accepts them", async (t) => {
  const f = await createFixture(t);
  let client = await sessionClient(await f.startWeb());
  const hotel = await shown(
    await client.post(threads, {
      commandId: randomUUID(),
      text: "Find a hotel",
    }),
  );
  await until(() => f.runtime.turns === 1);
  f.runtime.reply(1, "Hotel found.");
  await untilTaskWorkSettles(f, hotel.tasks[0]!.id);
  // As if the service stopped before recording the reply.
  f.db.prepare("DELETE FROM messages WHERE author = 'agent'").run();

  await f.reopen({ recover: false });
  client = await sessionClient(await f.startWeb());
  f.db.exec(
    "CREATE TEMP TRIGGER failing_recovery BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'forced'); END",
  );
  assert.throws(() => f.service.start(), /forced/);
  f.db.exec("DROP TRIGGER failing_recovery");
  const before = counts(f);
  const next = { commandId: randomUUID(), text: "Book it" };
  assert.deepEqual(await code(await client.post(messagesOf(hotel.id), next)), [
    503,
    "unavailable",
  ]);
  assert.deepEqual(counts(f), before);

  f.service.start();
  const booked = await shown(await client.post(messagesOf(hotel.id), next));
  assert.deepEqual(
    booked.messages.map((m) => [m.author, m.text]),
    [
      ["operator", "Find a hotel"],
      ["agent", "Hotel found."],
      ["operator", "Book it"],
    ],
  );
});

test("a request link names the task it is for: once a follow-up starts another task, sending it conflicts and records nothing", async (t) => {
  const f = await createFixture(t);
  const client = await sessionClient(await f.startWeb());
  const budget = await shown(
    await client.post(threads, { commandId: randomUUID(), text: "Budget" }),
  );
  const trip = await shown(
    await client.post(threads, { commandId: randomUUID(), text: "Trip" }),
  );
  const [task1] = trip.tasks.map((task) => task.id);
  const linksOf = `${threads}/${trip.id}/context-links`;
  const forTask1 = {
    commandId: randomUUID(),
    threadId: budget.id,
    lifetime: "request",
    taskId: task1,
  };
  const linked = await client.post(linksOf, forTask1);
  assert.equal(linked.status, 201);
  assert.deepEqual(
    (await shown(linked)).context.links.map((l) => l.taskId),
    [task1],
  );
  const pending = { ...forTask1, commandId: randomUUID() };

  const followed = await shown(
    await client.post(messagesOf(trip.id), {
      commandId: randomUUID(),
      text: "Flights",
    }),
  );
  const task2 = followed.tasks[1]!.id;
  // The later request binds even when its task was stamped earlier: order is by start.
  f.db.prepare("UPDATE tasks SET createdAt = 0 WHERE id = ?").run(task2);
  const receipts = () =>
    Number(
      (
        f.db.prepare("SELECT count(*) AS n FROM receipts").get() as {
          n: number;
        }
      ).n,
    );
  const before = { ...counts(f), receipts: receipts() };
  // Meant for Task 1, which is no longer the request it would bind to.
  assert.deepEqual(await code(await client.post(linksOf, pending)), [
    409,
    "conflict",
  ]);
  // A task of another thread, and a thread link naming a task, are refused too.
  assert.deepEqual(
    await code(
      await client.post(linksOf, {
        ...pending,
        commandId: randomUUID(),
        taskId: budget.tasks[0]!.id,
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(
      await client.post(linksOf, {
        ...pending,
        commandId: randomUUID(),
        lifetime: "thread",
      }),
    ),
    [400, "invalid-input"],
  );
  assert.deepEqual({ ...counts(f), receipts: receipts() }, before);
  // The recorded command replays unchanged, its id reused for Task 2 conflicts, and a new
  // command meant for Task 2 binds there.
  assert.equal((await client.post(linksOf, forTask1)).status, 200);
  assert.deepEqual(
    await code(await client.post(linksOf, { ...forTask1, taskId: task2 })),
    [409, "conflict"],
  );
  const forTask2 = await client.post(linksOf, {
    ...pending,
    commandId: randomUUID(),
    taskId: task2,
  });
  assert.equal(forTask2.status, 201);
  assert.deepEqual(
    (await shown(forTask2)).context.links.map((l) => l.taskId),
    [task1, task2],
  );
  const weather = await shown(
    await client.post(threads, { commandId: randomUUID(), text: "Weather" }),
  );
  const unnamed = await shown(
    await client.post(linksOf, {
      commandId: randomUUID(),
      threadId: weather.id,
      lifetime: "request",
    }),
  );
  assert.equal(
    unnamed.context.links.find((l) => l.threadId === weather.id)?.taskId,
    task2,
  );
});

test("an answer recorded while a task has no stored agent and none is configured keeps it owed a run, never done", async (t) => {
  const f = await createFixture(t);
  const client = await sessionClient(await f.startWeb());
  const opened = await shown(
    await client.post(threads, {
      commandId: randomUUID(),
      text: "Find a hotel",
    }),
  );
  const taskId = opened.tasks[0]!.id;
  await until(() => f.runtime.turns === 1);
  f.runtime.ask(1, { question: "Which area?" });
  f.runtime.reply(1, "Which area do you prefer?");
  await untilTaskWorkSettles(f, taskId);
  const [question] = (await read(client, opened.id)).decisions;

  // A task started before agents were kept has none stored.
  f.db.prepare("UPDATE tasks SET agent = NULL WHERE id = ?").run(taskId);
  await f.configure({});
  const answered = await client.post(
    `/api/assistant/v1/decisions/${question!.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: question!.revision,
      answers: { answer: { optionIds: [], text: "Near the river" } },
    },
  );
  assert.equal(answered.status, 200);
  assert.deepEqual(statuses(await read(client, opened.id)), ["waiting"]);
  assert.equal(runsOf(f, taskId).length, 1);
  await f.configure({ agent: { runtime: "claude" } });
  assert.deepEqual(statuses(await read(client, opened.id)), ["queued"]);
});

test("a task resumed after the clock went back follows its newest run, not the one with the latest time", async (t) => {
  let clock = 2_000_000_000_000;
  const f = await createFixture(t, undefined, () => clock);
  const client = await sessionClient(await f.startWeb());
  const opened = await shown(
    await client.post(threads, {
      commandId: randomUUID(),
      text: "Find a hotel",
    }),
  );
  const taskId = opened.tasks[0]!.id;
  await until(() => f.runtime.turns === 1);
  f.runtime.ask(1, { question: "Which area?" });
  f.runtime.reply(1, "Which area do you prefer?");
  await untilTaskWorkSettles(f, taskId);
  const [question] = (await read(client, opened.id)).decisions;

  clock -= 60_000;
  const answered = await client.post(
    `/api/assistant/v1/decisions/${question!.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: question!.revision,
      answers: { answer: { optionIds: [], text: "Near the river" } },
    },
  );
  assert.equal(answered.status, 200);
  await until(() => f.runtime.turns === 2);
  const resumed = await read(client, opened.id);
  assert.deepEqual(statuses(resumed), ["running"]);
  assert.deepEqual(
    resumed.tasks[0]!.runs.map((run) => run.status),
    ["done", "running"],
  );
  f.runtime.complete(2, "failed");
  await untilTaskWorkSettles(f, taskId);
  assert.deepEqual(statuses(await read(client, opened.id)), ["failed"]);
});
