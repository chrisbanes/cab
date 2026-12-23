import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { z } from "zod";
import { validated } from "../server/assistant.js";
import * as contracts from "../server/contracts.js";
import {
  questionAnswersSchema,
  questionFormSchema,
} from "../server/questions.js";
import { assistantThreadResponseSchema } from "../server/contracts.js";
import { lenient } from "../server/lenient.js";
import { AssistantClient } from "../web/src/assistant-api.js";
import {
  choiceForm,
  createFixture,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

type Json = Record<string, unknown>;
const extend = <T extends object>(value: T, extra: Json): T =>
  Object.assign(value, extra);

/** A real thread response, as the service sends it. */
async function threadResponse(t: Parameters<typeof createFixture>[0]) {
  const f = await createFixture(t);
  const client = await sessionClient(await f.startWeb());
  const response = await client.post("/api/assistant/v1/threads", {
    commandId: randomUUID(),
    text: "Find a hotel in Lisbon",
  });
  assert.equal(response.status, 201);
  return assistantThreadResponseSchema.parse(await response.json());
}

/** A real response to answering a thread's one question, as the service sends it. */
async function answeredDecisionResponse(
  t: Parameters<typeof createFixture>[0],
) {
  const f = await createFixture(t);
  const client = await sessionClient(await f.startWeb());
  const api = "/api/assistant/v1";
  const opened = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Write the guide",
      })
    ).json(),
  ).thread;
  await until(() => f.runtime.turns === 1);
  assert.equal((await f.runtime.ask(1, { form: choiceForm })).success, true);
  f.runtime.reply(1, "One choice first.");
  await untilTaskWorkSettles(f, opened.tasks[0]!.id);
  const [decision] = assistantThreadResponseSchema.parse(
    await (await client.get(`${api}/threads/${opened.id}`)).json(),
  ).thread.decisions;
  assert.ok(decision);
  const response = await client.post(`${api}/decisions/${decision.id}/answer`, {
    commandId: randomUUID(),
    expectedRevision: decision.revision,
    answers: { choice: { optionIds: ["members"], text: "" } },
  });
  assert.equal(response.status, 200);
  return contracts.assistantDecisionResponseSchema.parse(await response.json());
}

/** The client's outcome when the service answers `body` to both a POST and a GET. */
function outcomes(body: unknown, status = 200) {
  const client = new AssistantClient(
    async () => new Response(JSON.stringify(body), { status }),
  );
  const settle = (call: Promise<unknown>) =>
    call.then(
      (value) => ({ value }),
      (error: { code: string }) => ({ code: error.code }),
    );
  return Promise.all([
    settle(
      client.startThread({ commandId: randomUUID(), text: "hello" }, "csrf"),
    ),
    settle(client.readThread(randomUUID())),
  ]);
}

test("the web app ignores response fields it does not know, at any depth, and accepts the known ones", async (t) => {
  const real = await threadResponse(t);
  const known = real;
  assert.ok(real.thread.tasks.length > 0);

  const topLevel = { ...real, futureField: 1 };
  const nested = structuredClone(real);
  extend(nested.thread, { futureField: 1 });
  extend(nested.thread.tasks[0]!, { futureField: { deeper: true } });
  extend(nested.thread.context, { futureField: [] });
  for (const run of nested.thread.tasks[0]!.runs)
    extend(run, { futureField: "x" });

  for (const body of [topLevel, nested]) {
    for (const outcome of await outcomes(body)) {
      assert.deepEqual(outcome, { value: known });
    }
  }
});

// A tab predating `agentStop` ignores it as it does any unknown field (tested above).
test("a stopped task's agent state is optional: the web app reads a response with or without it", async (t) => {
  const real = await threadResponse(t);
  assert.equal(real.thread.tasks[0]!.agentStop, undefined);
  for (const agentStop of ["ending", "unconfirmed"] as const) {
    const stopped = structuredClone(real);
    extend(stopped.thread.tasks[0]!, { stoppedAt: 1, agentStop });
    assert.doesNotThrow(() =>
      validated(assistantThreadResponseSchema, stopped),
    );
    for (const outcome of await outcomes(stopped))
      assert.deepEqual(outcome, { value: stopped });
  }
});

test("the web app still refuses a response that lacks a known field or has an invalid one", async (t) => {
  const real = await threadResponse(t);
  const { id: _id, ...withoutId } = real.thread;
  const missing = { ...real, thread: withoutId };
  const invalid = structuredClone(real);
  Object.assign(invalid.thread.tasks[0]!, { status: "not-a-status" });
  const wrongVersion = { ...real, apiVersion: 99 };

  for (const body of [missing, invalid, wrongVersion]) {
    assert.deepEqual(await outcomes(body), [
      { code: "command-outcome-unknown" },
      { code: "unavailable" },
    ]);
  }
});

test("the web app reads an error body that carries fields it does not know", async () => {
  const body = {
    error: { code: "conflict", message: "Busy", futureField: 1 },
    futureField: 1,
  };
  assert.deepEqual(await outcomes(body, 409), [
    { code: "conflict" },
    { code: "conflict" },
  ]);
});

test("the service still refuses to send a response field the contract does not name", async (t) => {
  const real = await threadResponse(t);
  assert.doesNotThrow(() => validated(assistantThreadResponseSchema, real));
  assert.throws(() =>
    validated(assistantThreadResponseSchema, { ...real, futureField: 1 }),
  );
  const nested = structuredClone(real);
  extend(nested.thread.tasks[0]!, { futureField: 1 });
  assert.throws(() => validated(assistantThreadResponseSchema, nested));
});

test("every response schema the web app parses has a lenient form", () => {
  const schemas = Object.entries(contracts)
    .filter(([name]) =>
      /ResponseSchema$|^apiErrorSchema$|^sessionSchema$/.test(name),
    )
    .map(([, schema]) => schema as z.ZodType);
  assert.ok(schemas.length >= 12);
  for (const schema of schemas) assert.doesNotThrow(() => lenient(schema));
});

test("a lenient schema keeps the checks and union members of the schema it derives from", () => {
  const form = lenient(questionFormSchema);
  const future = structuredClone(choiceForm);
  const question = future.questions[0]!;
  extend(question, { futureField: 1 });
  if (question.kind !== "free-text")
    extend(question.options[0]!, { futureField: 1 });
  assert.deepEqual(form.parse(future), choiceForm);
  assert.equal(
    form.safeParse({
      ...choiceForm,
      questions: [...choiceForm.questions, ...choiceForm.questions],
    }).success,
    false,
  );
  assert.equal(
    form.safeParse({
      ...choiceForm,
      questions: [{ ...choiceForm.questions[0], kind: "unknown-kind" }],
    }).success,
    false,
  );
});

test("the web app ignores fields it does not know in a decision's answer entries, and still checks the known ones", async (t) => {
  const real = await answeredDecisionResponse(t);
  assert.deepEqual(real.decision.answers, {
    choice: { optionIds: ["members"], text: "" },
  });
  const withEntry = (entry: Json) => ({
    ...real,
    decision: { ...real.decision, answers: { choice: entry } },
  });
  const decide = (body: unknown) =>
    new AssistantClient(
      async () => new Response(JSON.stringify(body)),
    ).dismissDecision(
      real.decision.id,
      { commandId: randomUUID(), expectedRevision: 1 },
      "csrf",
    );

  assert.deepEqual(
    await decide(
      withEntry({ optionIds: ["members"], text: "", futureField: 1 }),
    ),
    real,
  );
  for (const entry of [
    { optionIds: ["members"] },
    { optionIds: "members", text: "" },
  ])
    await assert.rejects(decide(withEntry(entry)), {
      code: "command-outcome-unknown",
    });
});

test("the service still refuses to send an answer entry with a field the contract does not name", async (t) => {
  const real = await answeredDecisionResponse(t);
  assert.doesNotThrow(() =>
    validated(contracts.assistantDecisionResponseSchema, real),
  );
  assert.throws(() =>
    validated(contracts.assistantDecisionResponseSchema, {
      ...real,
      decision: {
        ...real.decision,
        answers: { choice: { optionIds: [], text: "", futureField: 1 } },
      },
    }),
  );
  assert.equal(
    questionAnswersSchema.safeParse({
      choice: { optionIds: [], text: "", futureField: 1 },
    }).success,
    false,
  );
});

test("the web app's session parsing ignores fields it does not know and still refuses a session without a token", () => {
  const session = lenient(contracts.sessionSchema);
  const known = { authenticated: true, csrfToken: "a".repeat(43) };
  assert.deepEqual(session.parse({ ...known, futureField: 1 }), known);
  assert.equal(session.safeParse({ authenticated: true }).success, false);
  assert.equal(
    session.safeParse({ ...known, csrfToken: "short" }).success,
    false,
  );
  assert.equal(
    contracts.sessionSchema.safeParse({ ...known, futureField: 1 }).success,
    false,
  );
});

test("a stopped run and a stopped watch attempt keep their v1 status values, so a tab open across the upgrade still reads them", async (t) => {
  // The values v1 clients know; a new one would make an open tab refuse the whole read.
  const runStatuses = ["queued", "running", "waiting", "done", "failed"];
  const attemptStates = ["queued", "running", "done", "failed"];
  let now = Date.parse("2026-12-14T09:00:00Z");
  const f = await createFixture(t, { agent: { runtime: "claude" } }, () => now);
  const client = await sessionClient(await f.startWeb());
  const api = "/api/assistant/v1";
  const home = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Release notes home",
      })
    ).json(),
  ).thread;
  await until(() => f.runtime.turns === 1);
  f.runtime.reply(1, "Noted.");
  await untilTaskWorkSettles(f, home.tasks[0]!.id);
  const { watch } = contracts.assistantWatchResponseSchema.parse(
    await (
      await client.post(`${api}/watches`, {
        commandId: randomUUID(),
        homeThreadId: home.id,
        instruction: "Check the release status",
        intervalMinutes: 5,
      })
    ).json(),
  );
  // The first check is due one interval after creation.
  now += 10 * 60_000;
  f.service.watches.tick();
  await until(() => f.runtime.turns === 2);
  const taskId = f.db.prepare("SELECT taskId FROM watch_occurrences").get()!
    .taskId as string;
  const stopped = await client.post(
    `${api}/threads/${home.id}/tasks/${taskId}/stop`,
    { commandId: randomUUID() },
  );
  assert.equal(stopped.status, 200);
  await untilTaskWorkSettles(f, taskId);

  const thread = await (await client.get(`${api}/threads/${home.id}`)).json();
  const watchRead = await (
    await client.get(`${api}/watches/${watch.id}`)
  ).json();
  const read = lenient(assistantThreadResponseSchema).parse(thread).thread;
  const run = read.tasks.find((x) => x.id === taskId)!.runs[0]!;
  assert.ok(run.stoppedAt !== undefined);
  for (const task of read.tasks)
    for (const r of task.runs) assert.ok(runStatuses.includes(r.status));
  const attempts = lenient(contracts.assistantWatchResponseSchema)
    .parse(watchRead)
    .watch.occurrences.flatMap((o) => o.attempts);
  assert.ok(attempts.some((a) => a.stoppedAt !== undefined));
  for (const a of attempts) assert.ok(attemptStates.includes(a.state));
  assert.deepEqual(contracts.assistantRunStatusSchema.options, runStatuses);
});
