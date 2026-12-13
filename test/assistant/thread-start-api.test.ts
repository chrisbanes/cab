import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import {
  assistantThreadResponseSchema,
  type AssistantThreadResponse,
} from "../../src/operator/assistant-contracts.js";
import type {
  AssistantAccess,
  TaskExclusions,
} from "../../src/standalone/assistant.js";
import { OperatorApiError } from "../../src/standalone/operator-api.js";
import {
  configureBuiltInAgent,
  pauseBuiltIn,
  ReplyingFixtureRuntime,
  sessionClient,
  untilTaskWorkSettles,
} from "../fixtures/assistant.js";
import { createOperatorFixture } from "../fixtures/operator-web.js";
import { databaseOf } from "../fixtures/service-internals.js";
import { until } from "../fixtures/until.js";

const threads = "/api/assistant/v1/threads";

async function started(t: { after: (fn: () => unknown) => void }) {
  const fixture = await createOperatorFixture(
    undefined,
    undefined,
    {},
    () => new ReplyingFixtureRuntime(),
  );
  t.after(() => fixture.close());
  configureBuiltInAgent(fixture.service);
  const web = await fixture.startWeb();
  return { fixture, web, client: await sessionClient(web) };
}

async function thread(response: Response): Promise<AssistantThreadResponse> {
  return assistantThreadResponseSchema.parse(await response.json());
}

/** Rows a start writes: threads, messages and built-in project tasks. */
function counts(fixture: Awaited<ReturnType<typeof started>>["fixture"]) {
  const db = databaseOf(fixture.service);
  const count = (sql: string, ...values: string[]) =>
    Number((db.prepare(sql).get(...values) as { n: number }).n);
  return {
    threads: count("SELECT count(*) AS n FROM assistant_threads"),
    messages: count("SELECT count(*) AS n FROM assistant_messages"),
    tasks: count(
      "SELECT count(*) AS n FROM domain_tasks WHERE projectId = ?",
      builtInProject.id,
    ),
  };
}

test("a request sent twice starts one thread and task, and its reply reads the same from a fresh client after a restart", async (t) => {
  const { fixture, web, client } = await started(t);
  const commandId = randomUUID(),
    text = "Find a hotel near the station\nunder 150 a night";

  // Concurrent duplicates, then a sequential replay: one thread, one message, one task.
  const [first, second] = await Promise.all([
    client.post(threads, { commandId, text }),
    client.post(threads, { commandId, text }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 201]);
  const started1 = await thread(first),
    started2 = await thread(second);
  assert.deepEqual(started1, started2);
  const replay = await client.post(threads, { commandId, text });
  assert.equal(replay.status, 200);
  assert.deepEqual((await thread(replay)).thread.id, started1.thread.id);
  const { thread: opened } = started1;
  assert.equal(opened.title, "Find a hotel near the station");
  assert.equal(opened.messages.length, 1);
  assert.deepEqual(
    {
      author: opened.messages[0]?.author,
      text: opened.messages[0]?.text,
      runId: opened.messages[0]?.runId,
    },
    { author: "operator", text, runId: null },
  );
  assert.equal(opened.tasks.length, 1);
  const taskId = opened.tasks[0]!.id;
  assert.equal(opened.messages[0]?.taskId, taskId);
  assert.deepEqual(counts(fixture), { threads: 1, messages: 1, tasks: 1 });

  // The built-in project's default agent runs it once, under the existing runtime rules.
  await until(() => fixture.runtime.turns === 1);
  assert.equal(fixture.runtime.prompts.length, 1);
  const runId = fixture.service
    .turnRequests()
    .find((request) => request.taskId === taskId)?.workId;
  assert.ok(runId);
  assert.equal(
    (await thread(await client.get(`${threads}/${opened.id}`))).thread.tasks[0]
      ?.status,
    "running",
  );

  // A reused command with a different message is refused without new work.
  const conflict = await client.post(threads, {
    commandId,
    text: "Something else",
  });
  assert.equal(conflict.status, 409);
  assert.equal(
    ((await conflict.json()) as { error: { code: string } }).error.code,
    "conflict",
  );
  assert.deepEqual(counts(fixture), { threads: 1, messages: 1, tasks: 1 });

  pauseBuiltIn(fixture.service);
  fixture.runtime.reply(1, "The Station Hotel has a room at 120.");
  await untilTaskWorkSettles(fixture.service, taskId);
  const replied = (await thread(await client.get(`${threads}/${opened.id}`)))
    .thread;
  assert.deepEqual(
    replied.messages.map((m) => [m.author, m.text, m.taskId, m.runId]),
    [
      ["operator", text, taskId, null],
      ["agent", "The Station Hotel has a room at 120.", taskId, runId],
    ],
  );
  assert.equal(new Set(replied.messages.map((m) => m.id)).size, 2);
  // The lead's turn ended without finishing the task, so cab may queue its next run.
  assert.deepEqual(replied.tasks[0]?.runs[0], { id: runId, status: "done" });
  // Reading again records no second reply for the run.
  assert.deepEqual(
    (await thread(await client.get(`${threads}/${opened.id}`))).thread.messages,
    replied.messages,
  );

  // The task stays ordinary project work.
  assert.equal((await client.get(`/api/operator/tasks/${taskId}`)).status, 200);

  // Restart on the same data directory; a new session reads identical history.
  await web.close();
  await fixture.reopen();
  const fresh = await sessionClient(await fixture.startWeb());
  const reread = (await thread(await fresh.get(`${threads}/${opened.id}`)))
    .thread;
  assert.deepEqual(reread.messages, replied.messages);
  assert.equal(reread.title, replied.title);
  assert.equal(reread.createdAt, replied.createdAt);
  const after = await fresh.post(threads, { commandId, text });
  assert.equal(after.status, 200);
  assert.equal((await thread(after)).thread.id, opened.id);
  assert.deepEqual(counts(fixture), { threads: 1, messages: 2, tasks: 1 });
});

test("assistant operations refuse unauthenticated, cross-site, read-only and invalid requests", async (t) => {
  const { fixture, web, client } = await started(t);
  const body = { commandId: randomUUID(), text: "Plan the weekend" };
  const anonymous = (path: string, init: RequestInit = {}) =>
    fetch(`${web.origin}${path}`, init);
  const json = { "content-type": "application/json" };
  const code = async (response: Response) =>
    [
      response.status,
      ((await response.json()) as { error: { code: string } }).error.code,
    ] as const;

  assert.deepEqual(
    await code(
      await anonymous(threads, {
        method: "POST",
        headers: { ...json, origin: web.origin },
        body: JSON.stringify(body),
      }),
    ),
    [401, "unauthenticated"],
  );
  assert.deepEqual(
    await code(await client.post(threads, body, { "x-csrf-token": "wrong" })),
    [403, "forbidden"],
  );
  assert.deepEqual(
    await code(
      await client.post(threads, body, { origin: "http://evil.example" }),
    ),
    [403, "forbidden"],
  );
  for (const invalid of [
    { commandId: "not-a-uuid", text: "Plan" },
    { commandId: randomUUID(), text: "   " },
    { commandId: randomUUID(), text: "x".repeat(16001) },
    { commandId: randomUUID(), text: "Plan", projectId: builtInProject.id },
  ])
    assert.deepEqual(await code(await client.post(threads, invalid)), [
      400,
      "invalid-input",
    ]);
  assert.deepEqual(await code(await client.get(threads)), [
    405,
    "method-not-allowed",
  ]);
  assert.deepEqual(counts(fixture), { threads: 0, messages: 0, tasks: 0 });

  const created = await client.post(threads, body);
  assert.equal(created.status, 201);
  const threadId = (await thread(created)).thread.id;
  assert.deepEqual(await code(await anonymous(`${threads}/${threadId}`)), [
    401,
    "unauthenticated",
  ]);
  for (const unknown of [randomUUID(), "not-a-thread"])
    assert.deepEqual(await code(await client.get(`${threads}/${unknown}`)), [
      404,
      "not-found",
    ]);

  // Credentials: reading needs read scope, starting needs read-write.
  const credentials = fixture.service.operatorCredentials();
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const reader = credentials.issue({ name: "reader", scope: "read" }).token;
  const writer = credentials.issue({
    name: "writer",
    scope: "read-write",
  }).token;
  assert.equal(
    (await anonymous(`${threads}/${threadId}`, { headers: bearer(reader) }))
      .status,
    200,
  );
  assert.deepEqual(
    await code(
      await anonymous(threads, {
        method: "POST",
        headers: { ...json, ...bearer(reader) },
        body: JSON.stringify({ commandId: randomUUID(), text: "Read only" }),
      }),
    ),
    [403, "insufficient-scope"],
  );
  assert.deepEqual(
    await code(
      await anonymous(`${threads}/${threadId}`, {
        headers: bearer("ens_00000000-0000-4000-8000-000000000000_x"),
      }),
    ),
    [401, "credential-invalid"],
  );
  const written = await anonymous(threads, {
    method: "POST",
    headers: { ...json, ...bearer(writer) },
    body: JSON.stringify({ commandId: randomUUID(), text: "From the CLI" }),
  });
  assert.equal(written.status, 201);
  assert.deepEqual(counts(fixture), { threads: 2, messages: 2, tasks: 2 });
});

test("a database from before subject threads gains them on start and keeps its project work", async (t) => {
  const { fixture, web } = await started(t);
  const taskId = randomUUID();
  await fixture.service.domain().execute({
    type: "task.create",
    actor: "operator",
    key: randomUUID(),
    projectId: builtInProject.id,
    taskId,
    title: "Earlier work",
    outcome: "Kept",
  });
  await web.close();
  await fixture.reopen();
  // As written by a release without the assistant tables.
  databaseOf(fixture.service).exec(
    "DROP TABLE assistant_messages; DROP TABLE assistant_threads",
  );
  await fixture.reopen();
  const fresh = await sessionClient(await fixture.startWeb());
  assert.equal((await fresh.get(`/api/operator/tasks/${taskId}`)).status, 200);
  const created = await fresh.post(threads, {
    commandId: randomUUID(),
    text: "After the upgrade",
  });
  assert.equal(created.status, 201);
});

/** Starts a thread whose task runs once and replies `reply`, leaving the project paused. */
async function repliedThread(
  setup: Awaited<ReturnType<typeof started>>,
  text: string,
  reply: string,
) {
  const { fixture, client } = setup;
  const commandId = randomUUID();
  const opened = (await thread(await client.post(threads, { commandId, text })))
    .thread;
  const taskId = opened.tasks[0]!.id;
  await until(() => fixture.runtime.turns === 1);
  pauseBuiltIn(fixture.service);
  fixture.runtime.reply(1, reply);
  await untilTaskWorkSettles(fixture.service, taskId);
  return { commandId, threadId: opened.id, taskId };
}

test("a reply a crash kept from being recorded is recorded at the next start, never by a read", async (t) => {
  const setup = await started(t);
  const { fixture, web, client } = setup;
  const { threadId } = await repliedThread(
    setup,
    "Check the train",
    "On time.",
  );
  const db = databaseOf(fixture.service);
  const runId = (
    db
      .prepare("SELECT runId FROM assistant_messages WHERE author = 'agent'")
      .get() as { runId: string }
  ).runId;
  // As if the service stopped between completing the run and recording its reply.
  db.prepare("DELETE FROM assistant_messages WHERE author = 'agent'").run();
  const read = (await thread(await client.get(`${threads}/${threadId}`)))
    .thread;
  assert.deepEqual(
    read.messages.map((m) => m.author),
    ["operator"],
  );
  assert.equal(counts(fixture).messages, 1);

  await web.close();
  await fixture.reopen();
  const fresh = await sessionClient(await fixture.startWeb());
  const recovered = (await thread(await fresh.get(`${threads}/${threadId}`)))
    .thread;
  assert.deepEqual(
    recovered.messages.map((m) => [m.author, m.text, m.runId]),
    [
      ["operator", "Check the train", null],
      ["agent", "On time.", runId],
    ],
  );
});

test("thread reads and replays redact with the current exclusions and withhold what cannot be shown", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const secret = "vault code 7731-alpha-quartz";
  const { commandId, threadId } = await repliedThread(
    setup,
    `Open the ${secret}`,
    `Opened with ${secret}.`,
  );
  // The secret becomes private only after both messages were stored.
  const domain = fixture.service.domain();
  const profileId = String(domain.project(builtInProject.id).leadProfileId);
  domain.execute({
    type: "profile.configure",
    actor: "operator",
    key: randomUUID(),
    profileId,
    expectedVersion: Number(domain.profile(profileId).version),
    instructions: secret,
  });
  const bodies = [
    await (await client.get(`${threads}/${threadId}`)).text(),
    await (
      await client.post(threads, { commandId, text: `Open the ${secret}` })
    ).text(),
  ];
  for (const body of bodies) {
    assert.ok(!body.includes(secret), "no part of the response shows it");
    const shown = assistantThreadResponseSchema.parse(JSON.parse(body)).thread;
    assert.equal(shown.title, "Open the [redacted]");
    assert.deepEqual(
      shown.messages.map((m) => m.text),
      ["Open the [redacted]", "Opened with [redacted]."],
    );
  }

  // Text too long to show safely is withheld, not a failed read.
  databaseOf(fixture.service)
    .prepare("UPDATE assistant_messages SET text = ? WHERE author = 'agent'")
    .run("x".repeat(70000));
  const long = await client.get(`${threads}/${threadId}`);
  assert.equal(long.status, 200);
  assert.deepEqual(
    (await thread(long)).thread.messages.map((m) => m.text),
    ["Open the [redacted]", null],
  );
  // A withheld first message withholds the title it would give.
  databaseOf(fixture.service)
    .prepare("UPDATE assistant_messages SET text = ? WHERE author = 'operator'")
    .run("y".repeat(70000));
  assert.equal(
    (await thread(await client.get(`${threads}/${threadId}`))).thread.title,
    "Untitled thread",
  );
});

test("no read shows a fragment of a value made private after a thread started", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  pauseBuiltIn(fixture.service);
  // Letters outside hex, so no identifier in a response can match a fragment by chance.
  const token = () =>
    Array.from(
      { length: 24 },
      () => "ghjkmnpqrstuvwxyz"[Math.floor(Math.random() * 17)],
    ).join("");
  const long = token(),
    lineOne = token(),
    lineTwo = token(),
    short = token();
  const cases = [
    // The value crosses character 119 of a long first line.
    { text: `${"Plan ".repeat(22)}${long} soon`, secret: long },
    // A multi-line value that starts on the first line.
    {
      text: `${lineOne}\n${lineTwo}\nand the rest`,
      secret: `${lineOne}\n${lineTwo}`,
    },
    { text: `Open gate ${short}`, secret: short },
  ];
  const opens = [];
  for (const { text } of cases) {
    const commandId = randomUUID();
    const { thread: opened } = await thread(
      await client.post(threads, { commandId, text }),
    );
    opens.push({ commandId, text, opened });
  }
  assert.deepEqual(
    opens.map(({ opened }) => opened.title),
    [
      `${"Plan ".repeat(22)}${long.slice(0, 9)}…`,
      lineOne,
      `Open gate ${short}`,
    ],
  );

  // Each becomes private only now, as its own profile's instructions.
  for (const { secret } of cases)
    fixture.service.domain().execute({
      type: "profile.create",
      actor: "operator",
      key: randomUUID(),
      profileId: randomUUID(),
      name: `Private ${secret.slice(0, 4)}`,
      instructions: secret,
      capabilities: "Coordination",
    });
  const fragments = [long, lineOne, lineTwo, short].flatMap((value) =>
    Array.from({ length: value.length - 7 }, (_, i) => value.slice(i, i + 8)),
  );
  const shared = await Promise.all(
    [
      "/api/operator/task-list",
      "/api/operator/inbox",
      "/api/operator/workspace",
    ].map(async (path) => ({
      path,
      body: await (await client.get(path)).text(),
    })),
  );
  for (const [index, { commandId, text, opened }] of opens.entries()) {
    const taskId = opened.tasks[0]?.id ?? "";
    const task = await client.get(`/api/operator/tasks/${taskId}`);
    assert.equal(task.status, 200);
    const bodies = [
      { path: "task", body: await task.text() },
      {
        path: "thread",
        body: await (await client.get(`${threads}/${opened.id}`)).text(),
      },
      {
        path: "replay",
        body: await (await client.post(threads, { commandId, text })).text(),
      },
      ...shared,
    ];
    for (const { path, body } of bodies)
      for (const fragment of fragments)
        assert.ok(!body.includes(fragment), `${path} of case ${index}`);
    // Only a message that is already a whole title is the task's title.
    assert.match(
      bodies[0]?.body ?? "",
      index === 2
        ? /"title":"Open gate \[redacted\]"/
        : /"title":"Thread request"/,
    );
  }
});

test("a run whose final answer was omitted adds no reply, even after an earlier message", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const opened = (
    await thread(
      await client.post(threads, { commandId: randomUUID(), text: "Sum it" }),
    )
  ).thread;
  const taskId = opened.tasks[0]?.id ?? "";
  await until(() => fixture.runtime.turns === 1);
  pauseBuiltIn(fixture.service);
  const before = (await thread(await client.get(`${threads}/${opened.id}`)))
    .thread.tasks[0]?.status;
  fixture.runtime.reply(1, "Working on it.", { omitted: "size-limit" });
  await untilTaskWorkSettles(fixture.service, taskId);
  const read = (await thread(await client.get(`${threads}/${opened.id}`)))
    .thread;
  assert.deepEqual(
    read.messages.map((m) => m.author),
    ["operator"],
  );
  assert.equal(counts(fixture).messages, 1);
  assert.equal(before, "running");
  assert.equal(read.tasks[0]?.status, "waiting");
});

/** Direct access for a thread that asks no questions. */
const access = (exclusions: TaskExclusions): AssistantAccess => ({
  exclusions,
  question: () => Promise.reject(new Error("No question was asked")),
  coordination: () => assert.fail("No decision command runs"),
});

test("a run that completes during a read is shown with its reply or as still running, never done without it", async (t) => {
  const { fixture, client } = await started(t);
  const opened = (
    await thread(
      await client.post(threads, { commandId: randomUUID(), text: "Tidy up" }),
    )
  ).thread;
  const taskId = opened.tasks[0]?.id ?? "";
  await until(() => fixture.runtime.turns === 1);
  pauseBuiltIn(fixture.service);
  const read = await fixture.service.assistant().read(
    opened.id,
    access(async () => {
      // The run finishes and records its reply while the read prepares exclusions.
      fixture.runtime.reply(1, "All tidy.");
      await untilTaskWorkSettles(fixture.service, taskId);
      return [];
    }),
  );
  const replied = new Set(read.thread.messages.map((m) => m.runId));
  const runs = read.thread.tasks.flatMap((task) => task.runs);
  assert.equal(runs.length, 1);
  for (const run of runs)
    assert.ok(run.status !== "done" || replied.has(run.id), run.status);
});

test("a thread created but not shown answers outcome-unknown, and a replay returns it", async (t) => {
  const { fixture } = await started(t);
  const assistant = fixture.service.assistant();
  const input = { commandId: randomUUID(), text: "Book the table" };
  const limit = async (): Promise<readonly string[]> => {
    throw new OperatorApiError(503, "redaction-limit");
  };
  for (let attempt = 0; attempt < 2; attempt++)
    await assert.rejects(
      assistant.start(input, access(limit)),
      (error: unknown) =>
        error instanceof OperatorApiError &&
        error.status === 503 &&
        error.code === "command-outcome-unknown",
    );
  assert.deepEqual(counts(fixture), { threads: 1, messages: 1, tasks: 1 });
  const replay = await assistant.start(
    input,
    access(async () => []),
  );
  assert.equal(replay.created, false);
  assert.equal(replay.response.thread.title, "Book the table");
  assert.deepEqual(counts(fixture), { threads: 1, messages: 1, tasks: 1 });
});

test("a credential revoked while the request body uploads starts nothing", async (t) => {
  const { fixture, web } = await started(t);
  const credentials = fixture.service.operatorCredentials();
  const issued = credentials.issue({ name: "writer", scope: "read-write" });
  const body = JSON.stringify({ commandId: randomUUID(), text: "Slow upload" });
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body.slice(0, 10)));
      finish = () => {
        controller.enqueue(new TextEncoder().encode(body.slice(10)));
        controller.close();
      };
    },
  });
  const response = fetch(`${web.origin}${threads}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${issued.token}`,
    },
    body: stream,
    duplex: "half",
  } as RequestInit);
  // The service has verified the credential and is reading the body.
  await until(
    () =>
      credentials.list().find((c) => c.id === issued.credential.id)
        ?.lastUsedAt != null,
  );
  credentials.revoke(issued.credential.id);
  finish();
  const answer = await response;
  assert.equal(answer.status, 401);
  assert.equal(
    ((await answer.json()) as { error: { code: string } }).error.code,
    "credential-invalid",
  );
  assert.deepEqual(counts(fixture), { threads: 0, messages: 0, tasks: 0 });
});
