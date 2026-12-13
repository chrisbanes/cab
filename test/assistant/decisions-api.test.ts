import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import {
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  type AssistantDecision,
} from "../../src/operator/assistant-contracts.js";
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

const api = "/api/assistant/v1";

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
type Setup = Awaited<ReturnType<typeof started>>;
type Client = Setup["client"];

const hotel = {
  form: {
    version: 1,
    questions: [
      {
        id: "hotel",
        kind: "single-choice",
        label: "Which hotel should I book?",
        description: "Both have rooms on the 14th; the Station is closer.",
        required: true,
        customAllowed: false,
        recommended: ["station"],
        options: [
          {
            id: "station",
            label: "Station Hotel",
            description: "Books 120 a night, non-refundable.",
          },
          {
            id: "harbour",
            label: "Harbour Inn",
            description: "Books 140 a night, free cancellation.",
          },
        ],
      },
    ],
  },
};

/** A thread whose agent asks two questions in one turn, then ends it; the project stays paused. */
async function askedTwice(setup: Setup, secret = "") {
  const { fixture, client } = setup;
  const opened = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: `Plan the trip ${secret}`.trim(),
      })
    ).json(),
  ).thread;
  const taskId = opened.tasks[0]!.id;
  await until(() => fixture.runtime.turns === 1);
  const workId = fixture.service
    .turnRequests()
    .find((request) => request.taskId === taskId)?.workId;
  const work = fixture.service.list().find((item) => item.workId === workId);
  assert.ok(work?.threadId && work.turnId);
  for (const [callId, args] of [
    ["hotel", hotel],
    [
      "train",
      {
        question: secret
          ? `Which train should I take for the ${secret}?`
          : "Which train should I take?",
      },
    ],
  ] as const)
    assert.equal(
      (
        await fixture.runtime.callTool({
          threadId: work.threadId,
          turnId: work.turnId,
          callId,
          tool: "cab_ask_question",
          arguments: args,
        })
      ).success,
      true,
    );
  pauseBuiltIn(fixture.service);
  fixture.runtime.reply(1, "Two choices before I book.");
  await untilTaskWorkSettles(fixture.service, taskId);
  return { threadId: opened.id, taskId };
}

const read = {
  thread: async (client: Client, id: string) =>
    assistantThreadResponseSchema.parse(
      await (await client.get(`${api}/threads/${id}`)).json(),
    ).thread,
  inbox: async (client: Client) =>
    assistantInboxResponseSchema.parse(
      await (await client.get(`${api}/inbox`)).json(),
    ).rows,
  today: async (client: Client) =>
    assistantTodayResponseSchema.parse(
      await (await client.get(`${api}/today`)).json(),
    ),
};

async function code(response: Response) {
  return [
    response.status,
    ((await response.json()) as { error: { code: string } }).error.code,
  ] as const;
}

async function decided(response: Response): Promise<AssistantDecision> {
  assert.equal(response.status, 200);
  return assistantDecisionResponseSchema.parse(await response.json()).decision;
}

const station = { hotel: { optionIds: ["station"], text: "" } },
  harbour = { hotel: { optionIds: ["harbour"], text: "" } };

test("two questions from one message are decided independently, keep their answers across a restart, and never overwrite the accepted choice", async (t) => {
  const setup = await started(t);
  const { fixture, client, web } = setup;
  const { threadId, taskId } = await askedTwice(setup);

  // Inbox and Today come from the same durable state: one row, two open decisions.
  assert.deepEqual(
    (await read.inbox(client)).map((r) => [r.threadId, r.openDecisions]),
    [[threadId, 2]],
  );
  const today = await read.today(client);
  const [hotelDecision, trainDecision] = today.decisions;
  assert.ok(hotelDecision && trainDecision);
  assert.deepEqual(
    today.decisions.map((d) => [d.kind, d.question, d.status, d.threadId]),
    [
      ["form", "Which hotel should I book?", "open", threadId],
      ["plain", "Which train should I take?", "open", threadId],
    ],
  );
  // Evidence and each option's consequence travel with the decision.
  const question = hotelDecision.form?.questions[0];
  assert.equal(
    question?.description,
    "Both have rooms on the 14th; the Station is closer.",
  );
  assert.deepEqual(
    question?.kind === "single-choice" &&
      question.options.map((o) => o.description),
    [
      "Books 120 a night, non-refundable.",
      "Books 140 a night, free cancellation.",
    ],
  );
  // The reply is reading material, not a decision.
  assert.deepEqual(
    today.reading.map((r) => [r.threadId, r.text]),
    [[threadId, "Two choices before I book."]],
  );
  assert.deepEqual(
    (await read.thread(client, threadId)).decisions.map((d) => d.id),
    [hotelDecision.id, trainDecision.id],
  );

  // Two clients answer the same decision at once with different choices: one is accepted.
  const writer = fixture.service
    .operatorCredentials()
    .issue({ name: "phone", scope: "read-write" }).token;
  const answer = `${api}/decisions/${hotelDecision.id}/answer`;
  const sessionCommand = {
      commandId: randomUUID(),
      expectedRevision: hotelDecision.revision,
      answers: station,
    },
    phoneCommand = {
      commandId: randomUUID(),
      expectedRevision: hotelDecision.revision,
      answers: harbour,
    };
  const [fromSession, fromPhone] = await Promise.all([
    client.post(answer, sessionCommand),
    fetch(`${web.origin}${answer}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${writer}`,
      },
      body: JSON.stringify(phoneCommand),
    }),
  ]);
  assert.deepEqual([fromSession.status, fromPhone.status].sort(), [200, 409]);
  const [winner, loser] =
    fromSession.status === 200
      ? [sessionCommand, fromPhone]
      : [phoneCommand, fromSession];
  assert.deepEqual(await code(loser), [409, "conflict"]);
  const accepted = await decided(
    fromSession.status === 200 ? fromSession : fromPhone,
  );
  assert.equal(accepted.status, "answered");
  assert.deepEqual(accepted.answers, winner.answers);

  // A replay returns the recorded decision. A changed payload under the key, the other choice
  // at the old or the current revision, and a dismissal all conflict, and change nothing.
  assert.deepEqual(await decided(await client.post(answer, winner)), accepted);
  assert.deepEqual(
    await code(
      await client.post(answer, {
        ...winner,
        answers: winner.answers === station ? harbour : station,
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(
      await client.post(answer, {
        commandId: randomUUID(),
        expectedRevision: hotelDecision.revision,
        answers: winner.answers === station ? harbour : station,
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(
      await client.post(answer, {
        commandId: randomUUID(),
        expectedRevision: accepted.revision,
        answers: winner.answers === station ? harbour : station,
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    await code(
      await client.post(`${api}/decisions/${hotelDecision.id}/dismiss`, {
        commandId: randomUUID(),
        expectedRevision: accepted.revision,
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    (await read.thread(client, threadId)).decisions[0],
    accepted,
  );
  // A key used for one command cannot dismiss.
  assert.deepEqual(
    await code(
      await client.post(`${api}/decisions/${trainDecision.id}/dismiss`, {
        commandId: winner.commandId,
        expectedRevision: trainDecision.revision,
      }),
    ),
    [409, "conflict"],
  );

  // Restart; a fresh client sees the remaining decision, the count and the recorded answer.
  await web.close();
  await fixture.reopen();
  const fresh = await sessionClient(await fixture.startWeb());
  assert.deepEqual(
    (await read.inbox(fresh)).map((r) => r.openDecisions),
    [1],
  );
  assert.deepEqual(
    (await read.today(fresh)).decisions.map((d) => d.id),
    [trainDecision.id],
  );
  const history = (await read.thread(fresh, threadId)).decisions;
  assert.deepEqual(
    history.map((d) => [d.id, d.status, d.answers]),
    [
      [hotelDecision.id, "answered", winner.answers],
      [trainDecision.id, "open", null],
    ],
  );

  // Dismissing the other records only its disposition: no answer, and the question stays as asked.
  const dismiss = {
    commandId: randomUUID(),
    expectedRevision: trainDecision.revision,
  };
  const dismissed = await decided(
    await fresh.post(`${api}/decisions/${trainDecision.id}/dismiss`, dismiss),
  );
  assert.deepEqual(
    [dismissed.status, dismissed.answers, dismissed.question],
    ["dismissed", null, "Which train should I take?"],
  );
  assert.deepEqual(
    await decided(
      await fresh.post(`${api}/decisions/${trainDecision.id}/dismiss`, dismiss),
    ),
    dismissed,
  );
  const db = databaseOf(fixture.service);
  assert.deepEqual(
    {
      ...db
        .prepare(
          "SELECT status, response FROM coordination_interactions WHERE interactionId = ?",
        )
        .get(trainDecision.id),
    },
    { status: "open", response: null },
  );
  assert.deepEqual(
    await code(
      await fresh.post(`${api}/decisions/${trainDecision.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: trainDecision.revision,
        answers: { answer: { optionIds: [], text: "The 9:15" } },
      }),
    ),
    [409, "conflict"],
  );
  assert.deepEqual(
    (await read.inbox(fresh)).map((r) => r.openDecisions),
    [0],
  );
  assert.deepEqual((await read.today(fresh)).decisions, []);

  // Both dispositions outlive the task.
  const domain = fixture.service.domain();
  domain.execute({
    type: "task.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: builtInProject.id,
    taskId,
    expectedVersion: Number(domain.task(taskId).version),
    state: "cancelled",
  });
  fixture.service.reconcileInbox();
  assert.deepEqual(
    (await read.thread(fresh, threadId)).decisions.map((d) => [
      d.status,
      d.answers,
    ]),
    [
      ["answered", winner.answers],
      ["dismissed", null],
    ],
  );
});

test("decision writes refuse unauthenticated, cross-site, read-only and invalid requests, and record nothing", async (t) => {
  const setup = await started(t);
  const { fixture, web, client } = setup;
  const { threadId } = await askedTwice(setup);
  const [open] = (await read.today(client)).decisions;
  assert.ok(open);
  const path = `${api}/decisions/${open.id}/answer`;
  const body = {
    commandId: randomUUID(),
    expectedRevision: open.revision,
    answers: station,
  };
  const credentials = fixture.service.operatorCredentials();
  const reader = credentials.issue({ name: "reader", scope: "read" }).token;
  const bearer = (token: string, method = "GET", sent?: unknown) =>
    fetch(`${web.origin}${method === "GET" ? `${api}/today` : path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(sent ? { body: JSON.stringify(sent) } : {}),
    });

  assert.deepEqual(
    await code(
      await fetch(`${web.origin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: web.origin },
        body: JSON.stringify(body),
      }),
    ),
    [401, "unauthenticated"],
  );
  assert.deepEqual(await code(await fetch(`${web.origin}${api}/today`)), [
    401,
    "unauthenticated",
  ]);
  assert.deepEqual(
    await code(await client.post(path, body, { "x-csrf-token": "wrong" })),
    [403, "forbidden"],
  );
  assert.deepEqual(
    await code(
      await client.post(path, body, { origin: "http://evil.example" }),
    ),
    [403, "forbidden"],
  );
  assert.deepEqual(await code(await bearer(reader, "POST", body)), [
    403,
    "insufficient-scope",
  ]);
  assert.equal((await bearer(reader)).status, 200);
  for (const invalid of [
    { ...body, expectedRevision: 0 },
    { ...body, commandId: "not-a-uuid" },
    { ...body, answers: { hotel: { optionIds: ["nowhere"], text: "" } } },
    { ...body, extra: true },
  ])
    assert.deepEqual(await code(await client.post(path, invalid)), [
      400,
      "invalid-input",
    ]);
  assert.deepEqual(await code(await client.get(path)), [
    405,
    "method-not-allowed",
  ]);
  assert.deepEqual(await code(await client.post(`${api}/today`, {})), [
    405,
    "method-not-allowed",
  ]);
  for (const unknown of [randomUUID(), "not-a-decision"])
    assert.deepEqual(
      await code(
        await client.post(`${api}/decisions/${unknown}/dismiss`, {
          commandId: randomUUID(),
          expectedRevision: 1,
        }),
      ),
      [404, "not-found"],
    );

  // Nothing was recorded: both decisions are open at the revisions first shown.
  assert.deepEqual(
    (await read.thread(client, threadId)).decisions.map((d) => [
      d.status,
      d.revision,
    ]),
    (await read.today(client)).decisions.map((d) => ["open", d.revision]),
  );
  assert.equal(
    (await read.today(client)).decisions[0]?.revision,
    open.revision,
  );
});

test("decision reads withhold questions that became private and never show them in Today, Inbox or the thread", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const secret = "vault code 7731-alpha-quartz";
  const { threadId } = await askedTwice(setup, secret);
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
  const lifecycle = () =>
    databaseOf(fixture.service)
      .prepare("SELECT * FROM inbox_lifecycle ORDER BY id")
      .all();
  const before = lifecycle();
  const bodies = await Promise.all(
    [`${api}/today`, `${api}/inbox`, `${api}/threads/${threadId}`].map(
      async (path) => (await client.get(path)).text(),
    ),
  );
  for (const body of bodies) assert.ok(!body.includes(secret));
  // Reads never write.
  assert.deepEqual(lifecycle(), before);
  const train = (await read.today(client)).decisions.find(
    (d) => d.kind === "plain",
  );
  assert.deepEqual(
    [train?.question, train?.form, train?.status],
    [null, null, "open"],
  );
  // A withheld question cannot be answered, but can be dismissed.
  assert.deepEqual(
    await code(
      await client.post(`${api}/decisions/${train?.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: train?.revision,
        answers: { answer: { optionIds: [], text: "Any" } },
      }),
    ),
    [403, "forbidden"],
  );
  assert.equal(
    (
      await decided(
        await client.post(`${api}/decisions/${train?.id}/dismiss`, {
          commandId: randomUUID(),
          expectedRevision: train?.revision,
        }),
      )
    ).status,
    "dismissed",
  );
});
