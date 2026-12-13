import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { builtInProject } from "../../src/core/project-names.js";
import { nativeQuestionForm } from "../../src/core/question-forms.js";
import type { StructuredQuestionSet } from "../../src/core/structured-questions.js";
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
import { databaseOf, startedOf } from "../fixtures/service-internals.js";
import {
  OperatorApi,
  OperatorApiError,
} from "../../src/standalone/operator-api.js";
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

/**
 * A thread whose agent asks two questions in one turn, then ends it; the project stays paused.
 * `natives` also records that many native runtime questions from the same turn, `more` asks
 * further questions, and `whileRunning` runs before the turn ends.
 */
async function askedTwice(
  setup: Setup,
  {
    secret = "",
    natives = 0,
    more = [],
    whileRunning,
    nativeQuestions = [
      {
        id: "seat",
        header: "Seat",
        question: "Window or aisle?",
        isOther: false,
        isSecret: false as const,
        options: [{ label: "Window", description: "Sit by the window" }],
      },
    ],
  }: {
    secret?: string;
    natives?: number;
    nativeQuestions?: StructuredQuestionSet;
    more?: readonly (readonly [string, Record<string, unknown>])[];
    whileRunning?: () => Promise<void>;
  } = {},
) {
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
    ...more,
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
  for (let requestId = 1; requestId <= natives; requestId++) {
    const at = {
      threadId: work.threadId,
      turnId: work.turnId,
      itemId: `item-${requestId}`,
    };
    startedOf(fixture.service).coordination.recordRuntimeQuestion({
      identity: { ...at, requestId, runtimeGeneration: "generation" },
      request: {
        ...at,
        isBlocking: false as const,
        autoResolutionMs: null,
        questions: nativeQuestions,
      },
      qualification: {
        codexVersion: "codex-cli 0.159.0" as const,
        executableHash: "a".repeat(64),
        threadId: work.threadId,
        runtimeGeneration: "generation",
        mode: "default" as const,
        model: "fixture",
        modelProvider: "fixture",
        reasoningEffort: null,
        serviceTier: null,
        developerInstructionsDigest: "b".repeat(64),
        continuation: "synchronous" as const,
      },
    });
  }
  await whileRunning?.();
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
  // A blank plain answer is refused before its key is bound to anything.
  const train = (await read.today(client)).decisions[1];
  const blank = randomUUID();
  assert.deepEqual(
    await code(
      await client.post(`${api}/decisions/${train?.id}/answer`, {
        commandId: blank,
        expectedRevision: train?.revision,
        answers: { answer: { optionIds: [], text: "   " } },
      }),
    ),
    [400, "invalid-input"],
  );
  assert.equal(
    databaseOf(fixture.service)
      .prepare(
        "SELECT COUNT(*) AS n FROM coordination_operator_receipts WHERE commandKey = ?",
      )
      .get(blank)?.n,
    0,
  );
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
  const { threadId } = await askedTwice(setup, { secret });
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

test("an answer whose caller loses authority while its question is read records nothing", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  await askedTwice(setup);
  const [open] = (await read.today(client)).decisions;
  assert.ok(open);
  const operator = new OperatorApi(fixture.service);
  let revoked = false;
  const access = {
    exclusions: () => assert.fail("not read"),
    // Authority lapses while the question is read, before the write.
    question: async (taskId: string, interactionId: string) => {
      const data = (await operator.readQuestion(taskId, interactionId)).data;
      revoked = true;
      return data;
    },
    coordination: () => fixture.service.coordinationView(),
  };
  const commandId = randomUUID();
  await assert.rejects(
    fixture.service
      .assistant()
      .answer(
        open.id,
        { commandId, expectedRevision: open.revision, answers: station },
        access,
        () => {
          if (revoked) throw new OperatorApiError(401, "unauthenticated");
        },
      ),
    (error) => error instanceof OperatorApiError && error.status === 401,
  );
  assert.equal((await read.today(client)).decisions[0]?.status, "open");
  assert.deepEqual(
    databaseOf(fixture.service)
      .prepare(
        "SELECT scope FROM coordination_operator_receipts WHERE commandKey = ?",
      )
      .all(commandId),
    [],
  );
});

test("a command id stays bound to its whole request across a restart", async (t) => {
  const setup = await started(t);
  const { fixture, client, web } = setup;
  const { threadId } = await askedTwice(setup);
  const [hotelDecision, trainDecision] = (await read.today(client)).decisions;
  assert.ok(hotelDecision && trainDecision);
  const answer = {
      commandId: randomUUID(),
      expectedRevision: trainDecision.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    dismiss = {
      commandId: randomUUID(),
      expectedRevision: hotelDecision.revision,
    };
  const answerPath = `${api}/decisions/${trainDecision.id}/answer`,
    dismissPath = `${api}/decisions/${hotelDecision.id}/dismiss`;
  const answered = await decided(await client.post(answerPath, answer));
  const dismissed = await decided(await client.post(dismissPath, dismiss));
  await web.close();
  await fixture.reopen();
  const fresh = await sessionClient(await fixture.startWeb());
  for (const [path, changed] of [
    [answerPath, { ...answer, expectedRevision: answer.expectedRevision + 1 }],
    [
      answerPath,
      {
        ...answer,
        answers: { ...answer.answers, other: { optionIds: [], text: "x" } },
      },
    ],
    [
      dismissPath,
      { ...dismiss, expectedRevision: dismiss.expectedRevision + 1 },
    ],
  ] as const)
    assert.deepEqual(await code(await fresh.post(path, changed)), [
      409,
      "conflict",
    ]);
  assert.deepEqual(
    await decided(await fresh.post(answerPath, answer)),
    answered,
  );
  assert.deepEqual(
    await decided(await fresh.post(dismissPath, dismiss)),
    dismissed,
  );
  assert.deepEqual(
    (await read.thread(fresh, threadId)).decisions.map((d) => [
      d.status,
      d.answers,
    ]),
    [
      ["dismissed", null],
      ["answered", answer.answers],
    ],
  );
});

test("a native question is open only while its runtime can take the answer, and withdrawn for reads and writes alike", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const db = () => databaseOf(fixture.service);
  const natives = async () =>
    (await read.today(client)).decisions.filter((d) => d.kind === "native");
  let asked: AssistantDecision | undefined;
  const { threadId } = await askedTwice(setup, {
    natives: 1,
    whileRunning: async () => {
      fixture.service.reconcileInbox();
      [asked] = await natives();
      assert.equal(asked?.status, "open");
    },
  });
  assert.ok(asked);
  const before = asked;
  // Its turn ended, so the runtime cannot take an answer, though the request is still available.
  const state = () => ({
    ...db()
      .prepare(
        "SELECT q.requestState, i.status, l.status AS lifecycle FROM coordination_runtime_questions q JOIN coordination_interactions i ON i.interactionId = q.interactionId JOIN inbox_lifecycle l ON l.id = q.interactionId WHERE q.interactionId = ?",
      )
      .get(before.id),
  });
  assert.deepEqual(state(), {
    requestState: "available",
    status: "open",
    lifecycle: "actionable",
  });
  const withdrawn = async () => {
    assert.deepEqual(await natives(), []);
    const now = (await read.thread(client, threadId)).decisions.find(
      (d) => d.id === before.id,
    );
    assert.equal(now?.status, "withdrawn");
    // Withdrawal changes the revision, though neither the question nor its Inbox item changed.
    assert.notEqual(now?.revision, before.revision);
    for (const [action, body] of [
      ["dismiss", {}],
      ["answer", { answers: { q0: { optionIds: [], text: "Aisle" } } }],
    ] as const)
      for (const expectedRevision of [before.revision, now!.revision])
        assert.deepEqual(
          await code(
            await client.post(`${api}/decisions/${before.id}/${action}`, {
              commandId: randomUUID(),
              expectedRevision,
              ...body,
            }),
          ),
          [409, "conflict"],
        );
  };
  await withdrawn();
  // A runtime restart closes the request itself; the decision stays withdrawn.
  startedOf(fixture.service).coordination.invalidateRuntimeQuestions("restart");
  assert.equal(state().requestState, "unavailable");
  await withdrawn();
  assert.equal(state().lifecycle, "actionable");
});

test("a dismissed decision restored to the Inbox is open again, and withdrawn once its task ends", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const { threadId, taskId } = await askedTwice(setup);
  const [, train] = (await read.today(client)).decisions;
  assert.ok(train);
  await decided(
    await client.post(`${api}/decisions/${train.id}/dismiss`, {
      commandId: randomUUID(),
      expectedRevision: train.revision,
    }),
  );
  const lifecycle = databaseOf(fixture.service)
    .prepare("SELECT revision FROM inbox_lifecycle WHERE id = ?")
    .get(train.id) as { revision: number };
  fixture.service.inboxLifecycle().command(
    {
      type: "inbox.restore",
      key: randomUUID(),
      itemId: train.id,
      expectedRevision: lifecycle.revision,
    },
    () => {},
  );
  const restored = (await read.today(client)).decisions.find(
    (d) => d.id === train.id,
  );
  assert.equal(restored?.status, "open");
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
  assert.equal(
    (await read.thread(client, threadId)).decisions.find(
      (d) => d.id === train.id,
    )?.status,
    "withdrawn",
  );
});

test("an answer larger than an ordinary command is accepted within the structured-answer allowance", async (t) => {
  const setup = await started(t);
  const { client } = setup;
  const notes = {
    form: {
      version: 1,
      questions: Array.from({ length: 5 }, (_, index) => ({
        id: `note${index}`,
        kind: "free-text",
        label: `Note ${index}`,
        required: true,
      })),
    },
  };
  await askedTwice(setup, { more: [["notes", notes]] });
  const decision = (await read.today(client)).decisions.find(
    (d) => d.form?.questions.length === 5,
  );
  assert.ok(decision);
  const body = {
    commandId: randomUUID(),
    expectedRevision: decision.revision,
    answers: Object.fromEntries(
      notes.form.questions.map((q) => [
        q.id,
        { optionIds: [], text: "x".repeat(14000) },
      ]),
    ),
  };
  assert.ok(JSON.stringify(body).length > 64 * 1024);
  assert.equal(
    (
      await decided(
        await client.post(`${api}/decisions/${decision.id}/answer`, body),
      )
    ).status,
    "answered",
  );
  // Dismissal carries no answer, so it keeps the ordinary limit.
  assert.equal(
    (
      await client.post(`${api}/decisions/${decision.id}/dismiss`, {
        ...body,
        answers: undefined,
        padding: "x".repeat(70 * 1024),
      })
    ).status,
    413,
  );
});

test("a question too large to show withholds only its own decision, and other threads and decisions still read", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  // The largest options a runtime request may carry, which the form adds option ids to.
  let oversized: StructuredQuestionSet = [];
  for (let length = 2700; length > 0; length--) {
    oversized = [
      {
        id: "seat",
        header: "Seat",
        question: "Which seat?",
        isOther: false,
        isSecret: false,
        options: Array.from({ length: 100 }, (_, index) => ({
          label: `Seat ${index}`,
          description: "x".repeat(length),
        })),
      },
    ];
    if (JSON.stringify({ questions: oversized }).length < 256 * 1024 - 512)
      break;
  }
  assert.throws(() => nativeQuestionForm(oversized));
  const native = async () =>
    (await read.thread(client, threadId)).decisions.find(
      (d) => d.kind === "native",
    );
  let threadId = "";
  ({ threadId } = await askedTwice(setup, {
    natives: 1,
    nativeQuestions: oversized,
    whileRunning: async () => {
      fixture.service.reconcileInbox();
      threadId = (await read.inbox(client))[0]!.threadId;
      const open = await native();
      assert.deepEqual(
        [open?.status, open?.question, open?.form, open?.answers],
        ["open", null, null, null],
      );
      // Withheld: it cannot be answered, but it can be dismissed.
      assert.deepEqual(
        await code(
          await client.post(`${api}/decisions/${open?.id}/answer`, {
            commandId: randomUUID(),
            expectedRevision: open?.revision,
            answers: { seat: { optionIds: ["0"], text: "" } },
          }),
        ),
        [403, "forbidden"],
      );
      assert.equal(
        (
          await decided(
            await client.post(`${api}/decisions/${open?.id}/dismiss`, {
              commandId: randomUUID(),
              expectedRevision: open?.revision,
            }),
          )
        ).status,
        "dismissed",
      );
    },
  }));
  const unrelated = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Something else",
      })
    ).json(),
  ).thread;
  assert.deepEqual(
    (await read.thread(client, threadId)).decisions.map((d) => [
      d.kind,
      d.question !== null,
    ]),
    [
      ["form", true],
      ["plain", true],
      ["native", false],
    ],
  );
  assert.deepEqual(
    (await read.today(client)).decisions.map((d) => d.kind),
    ["form", "plain"],
  );
  assert.deepEqual(
    (await read.inbox(client)).map((r) => [r.threadId, r.openDecisions]).sort(),
    [
      [threadId, 2],
      [unrelated.id, 0],
    ].sort(),
  );
  assert.equal((await read.thread(client, unrelated.id)).id, unrelated.id);
});

test("a decision withdrawn because its work stopped returns to its earlier revision once the work is held again", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  let running: AssistantDecision | undefined;
  const { threadId, taskId } = await askedTwice(setup, {
    natives: 1,
    whileRunning: async () => {
      fixture.service.reconcileInbox();
      running = (await read.today(client)).decisions.find(
        (d) => d.kind === "native",
      );
    },
  });
  assert.ok(running);
  const answer = () =>
    client.post(`${api}/decisions/${running?.id}/answer`, {
      commandId: randomUUID(),
      expectedRevision: running?.revision,
      answers: { seat: { optionIds: ["0"], text: "" } },
    });
  const shown = async () =>
    (await read.thread(client, threadId)).decisions.find(
      (d) => d.id === running?.id,
    );
  // The run completed: withdrawn, and the answer is refused.
  assert.equal((await shown())?.status, "withdrawn");
  assert.deepEqual(await code(await answer()), [409, "conflict"]);
  // A late terminal anomaly holds the work again: the decision is back where the client saw it.
  const db = databaseOf(fixture.service);
  const workId = fixture.service
    .turnRequests()
    .find((request) => request.taskId === taskId)?.workId;
  assert.ok(workId);
  const intent = db
    .prepare("SELECT id FROM execution_intents WHERE workId = ?")
    .get(workId) as { id: string };
  startedOf(fixture.service).state.holdTerminalConflict(
    intent.id,
    "late terminal anomaly",
  );
  assert.deepEqual(
    [(await shown())?.status, (await shown())?.revision],
    ["open", running.revision],
  );
  // Accepted once at that revision; a second answer conflicts.
  assert.equal((await decided(await answer())).status, "answered");
  assert.deepEqual(await code(await answer()), [409, "conflict"]);
});

test("an identical dismissal replayed after the decision was restored applies nothing and returns it as it now stands", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  await askedTwice(setup);
  const [, train] = (await read.today(client)).decisions;
  assert.ok(train);
  const path = `${api}/decisions/${train.id}/dismiss`,
    dismiss = { commandId: randomUUID(), expectedRevision: train.revision };
  assert.equal(
    (await decided(await client.post(path, dismiss))).status,
    "dismissed",
  );
  const db = databaseOf(fixture.service);
  const lifecycle = () => ({
    ...db
      .prepare("SELECT status, revision FROM inbox_lifecycle WHERE id = ?")
      .get(train.id),
  });
  await new OperatorApi(fixture.service).execute({
    type: "inbox.restore",
    key: randomUUID(),
    itemId: train.id,
    expectedRevision: Number(lifecycle().revision),
  });
  const restored = lifecycle();
  const receipts = () =>
    db
      .prepare(
        "SELECT key, result FROM inbox_lifecycle_receipts WHERE itemId = ? ORDER BY rowid",
      )
      .all(train.id)
      .map((row) => ({ ...row }));
  const before = receipts();
  const replayed = await decided(await client.post(path, dismiss));
  assert.equal(replayed.status, "open");
  assert.deepEqual(lifecycle(), { ...restored, status: "actionable" });
  assert.deepEqual(receipts(), before);
});
