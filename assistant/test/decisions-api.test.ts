import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ApiError as OperatorApiError } from "../server/assistant.js";
import {
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
  type AssistantDecision,
} from "../server/contracts.js";
import { intact } from "../server/redaction.js";
import {
  nativeQuestionForm,
  type StructuredQuestionSet,
} from "../server/questions.js";
import {
  createFixture,
  sessionClient,
  until,
  untilTaskWorkSettles,
} from "./fixtures.js";

const api = "/api/assistant/v1";

async function started(t: { after: (fn: () => unknown) => void }) {
  const fixture = await createFixture(t);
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
 * A thread whose agent asks two questions in one turn, then ends it.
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
  for (const [, args] of [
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
    assert.equal((await fixture.runtime.ask(1, args)).success, true);
  for (let requestId = 1; requestId <= natives; requestId++)
    void fixture.runtime.native(1, nativeQuestions);
  await whileRunning?.();
  fixture.runtime.reply(1, "Two choices before I book.");
  await untilTaskWorkSettles(fixture, taskId);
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
  // Today names the thread its decisions belong to, as the thread read does.
  assert.deepEqual(today.threadTitles, {
    [threadId]: (await read.thread(client, threadId)).title,
  });
  assert.deepEqual(
    (await read.thread(client, threadId)).decisions.map((d) => d.id),
    [hotelDecision.id, trainDecision.id],
  );

  // Two clients answer the same decision at once with different choices: one is accepted.
  const phone = await sessionClient(web);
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
    phone.post(answer, phoneCommand),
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
  const db = fixture.db;
  assert.deepEqual(
    {
      ...db
        .prepare(
          "SELECT status, answers AS response FROM questions WHERE id = ?",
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
  db.prepare("UPDATE tasks SET state = 'cancelled' WHERE id = ?").run(taskId);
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

test("Today names the thread of every snoozed decision too, and no thread without one", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const { threadId } = await askedTwice(setup);
  // A thread with a reply but no decision is reading only.
  await client.post(`${api}/threads`, {
    commandId: randomUUID(),
    text: "Check the weather",
  });
  await until(() => fixture.runtime.turns === 2);
  fixture.runtime.reply(2, "Sunny.");
  await until(async () => (await read.today(client)).reading.length === 2);
  for (const decision of (await read.today(client)).decisions)
    assert.equal(
      (
        await client.post(`${api}/decisions/${decision.id}/snooze`, {
          commandId: randomUUID(),
          until: Date.now() + 3_600_000,
        })
      ).status,
      200,
    );
  const today = await read.today(client);
  assert.deepEqual([today.decisions.length, today.snoozed.length], [0, 2]);
  assert.deepEqual(today.threadTitles, { [threadId]: "Plan the trip" });
});

test("a decision's snooze or End snooze sent for a snooze revision since moved is refused and changes nothing", async (t) => {
  const setup = await started(t);
  const { client } = setup;
  await askedTwice(setup);
  const [decision] = (await read.today(client)).decisions;
  assert.equal(decision!.snoozeRevision, 0);
  const snooze = (body: Record<string, unknown>) =>
    client.post(`${api}/decisions/${decision!.id}/snooze`, body);
  const stored = () =>
    setup.fixture.db
      .prepare(
        "SELECT snoozedUntil, snoozeRevision, revision FROM questions WHERE id = ?",
      )
      .get(decision!.id);
  const hour = 3_600_000;

  const first = {
    commandId: randomUUID(),
    until: Date.now() + hour,
    expectedSnoozeRevision: 0,
  };
  const applied = await decided(await snooze(first));
  assert.deepEqual(
    [applied.snoozedUntil, applied.snoozeRevision, applied.revision],
    [first.until, 1, decision!.revision],
  );
  // Without an expected revision it replaces whatever is there, and still moves it.
  const later = Date.now() + 2 * hour;
  const unchecked = await decided(
    await snooze({ commandId: randomUUID(), until: later }),
  );
  assert.deepEqual(
    [unchecked.snoozedUntil, unchecked.snoozeRevision],
    [later, 2],
  );
  const before = { ...stored() };
  for (const until of [Date.now() + 3 * hour, null])
    assert.deepEqual(
      await code(
        await snooze({
          commandId: randomUUID(),
          until,
          expectedSnoozeRevision: 1,
        }),
      ),
      [409, "conflict"],
    );
  assert.deepEqual({ ...stored() }, before);

  const ended = await decided(
    await snooze({
      commandId: randomUUID(),
      until: null,
      expectedSnoozeRevision: 2,
    }),
  );
  assert.deepEqual([ended.snoozedUntil, ended.snoozeRevision], [null, 3]);
  // The first command committed: its replay is no conflict, and applies nothing again.
  const replayed = await decided(await snooze(first));
  assert.deepEqual([replayed.snoozedUntil, replayed.snoozeRevision], [null, 3]);
});

test("an answered cab decision is in Today's Sent with no reply, redacted as its thread read shows it", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  const { threadId } = await askedTwice(setup);
  const [hotelDecision, train] = (await read.today(client)).decisions;
  await decided(
    await client.post(`${api}/decisions/${hotelDecision!.id}/answer`, {
      commandId: randomUUID(),
      expectedRevision: hotelDecision!.revision,
      answers: station,
    }),
  );
  const secret = "gate code 4417-delta";
  await decided(
    await client.post(`${api}/decisions/${train!.id}/answer`, {
      commandId: randomUUID(),
      expectedRevision: train!.revision,
      answers: { answer: { optionIds: [], text: `Take the 9:10, ${secret}` } },
    }),
  );
  await fixture.secret(secret);
  const today = await read.today(client);
  assert.deepEqual(today.decisions, []);
  const shown = (await read.thread(client, threadId)).decisions;
  // Newest answer first, each exactly as the thread read shows it.
  assert.deepEqual(
    today.sent,
    [train!.id, hotelDecision!.id].map((id) => shown.find((d) => d.id === id)),
  );
  assert.deepEqual(
    today.sent.map((d) => [d.reply, d.answers === null]),
    [
      [undefined, true],
      [undefined, false],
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
  const credentials = fixture.service.credentials;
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
    "forbidden",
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
    fixture.db
      .prepare("SELECT COUNT(*) AS n FROM receipts WHERE commandId = ?")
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
  await fixture.secret(secret);
  const lifecycle = () =>
    ["questions", "receipts"].map((table) =>
      fixture.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  const before = lifecycle();
  const bodies = await Promise.all(
    [`${api}/today`, `${api}/inbox`, `${api}/threads/${threadId}`].map(
      async (path) => (await client.get(path)).text(),
    ),
  );
  for (const body of bodies) assert.ok(!body.includes(secret));
  // Reads never write.
  assert.deepEqual(lifecycle(), before);
  // Today's thread title is redacted as the thread read shows it.
  assert.deepEqual((await read.today(client)).threadTitles, {
    [threadId]: (await read.thread(client, threadId)).title,
  });
  // A title that can't be shown safely is null.
  await fixture.secret(secret, "x".repeat(64 * 1024 + 1));
  assert.deepEqual((await read.today(client)).threadTitles, {
    [threadId]: null,
  });
  await fixture.secret(secret);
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
  let revoked = false;
  const access = {
    // Authority lapses while the question is read, before the write.
    exclusions: async () => {
      revoked = true;
      return [];
    },
  };
  const commandId = randomUUID();
  await assert.rejects(
    fixture.service.assistant.answer(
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
    fixture.db
      .prepare("SELECT commandId FROM receipts WHERE commandId = ?")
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
  const natives = async () =>
    (await read.today(client)).decisions.filter((d) => d.kind === "native");
  let asked: AssistantDecision | undefined;
  const { threadId } = await askedTwice(setup, {
    natives: 1,
    whileRunning: async () => {
      [asked] = await natives();
      assert.equal(asked?.status, "open");
    },
  });
  assert.ok(asked);
  const before = asked;
  // Its turn ended, so the runtime cannot take an answer, though the request is still available.
  const state = () => ({
    ...fixture.db
      .prepare("SELECT status, dismissedAt FROM questions WHERE id = ?")
      .get(before.id),
  });
  assert.deepEqual(state(), { status: "open", dismissedAt: null });
  const withdrawn = async (client: Client) => {
    assert.deepEqual(
      (await read.today(client)).decisions.filter((d) => d.kind === "native"),
      [],
    );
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
  await withdrawn(client);
  // A restart; the decision stays withdrawn.
  await fixture.reopen();
  await withdrawn(await sessionClient(await fixture.startWeb()));
  assert.deepEqual(state(), { status: "open", dismissedAt: null });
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
  const { client } = setup;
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

test("a decision withdrawn because its work stopped refuses an answer", async (t) => {
  const setup = await started(t);
  const { client } = setup;
  let running: AssistantDecision | undefined;
  const { threadId } = await askedTwice(setup, {
    natives: 1,
    whileRunning: async () => {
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
});

test("an answer retried with its questions in another order is the same request", async (t) => {
  const setup = await started(t);
  const { client } = setup;
  const trip = {
    form: {
      version: 1,
      questions: ["outbound", "return"].map((id) => ({
        id,
        kind: "free-text",
        label: `Which ${id} train?`,
        required: true,
      })),
    },
  };
  await askedTwice(setup, { more: [["trip", trip]] });
  const decision = (await read.today(client)).decisions.find(
    (d) => d.form?.questions.length === 2,
  );
  assert.ok(decision);
  const path = `${api}/decisions/${decision.id}/answer`,
    commandId = randomUUID(),
    outbound = { optionIds: [], text: "The 9:15" },
    back = { optionIds: [], text: "The 17:40" };
  const answered = await decided(
    await client.post(path, {
      commandId,
      expectedRevision: decision.revision,
      answers: { outbound, return: back },
    }),
  );
  assert.deepEqual(
    await decided(
      await client.post(path, {
        commandId,
        expectedRevision: decision.revision,
        answers: { return: back, outbound },
      }),
    ),
    answered,
  );
});

test("a question is withheld only for what the agent or operator wrote, never for the names and literals of cab's own shapes", async (t) => {
  const setup = await started(t);
  const { fixture, client } = setup;
  // Private values that are names and literals of cab's question shapes.
  await fixture.secret(
    "prompt",
    "question",
    "label",
    "answer",
    "kind",
    "free-text",
    "version",
    "header",
    "options",
    "description",
  );
  const opened = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).json(),
  ).thread;
  await until(() => fixture.runtime.turns === 1);
  const [form] = hotel.form.questions;
  const ask = async (args: Record<string, unknown>) =>
    assert.equal((await fixture.runtime.ask(1, args)).success, true);
  await ask({ question: "Which train should I take?" });
  await ask({ question: "Which tram?", context: "Both run from the station." });
  await ask(hotel);
  // What the agent wrote holds a private value: its text, a label and an id.
  await ask({ question: "What is the prompt for the train?" });
  await ask({
    form: { ...hotel.form, questions: [{ ...form, label: "Which label?" }] },
  });
  await ask({
    form: { ...hotel.form, questions: [{ ...form, id: "kind" }] },
  });
  void fixture.runtime.native(1, [
    {
      id: "seat",
      header: "Seat",
      question: "Window or aisle?",
      isOther: false,
      isSecret: false,
      options: [{ label: "Window", description: "Sit by the window" }],
    },
  ]);
  const shown = (await read.thread(client, opened.id)).decisions;
  assert.deepEqual(
    shown.map((d) => [d.kind, d.question]),
    [
      ["plain", "Which train should I take?"],
      ["form", "Which tram?"],
      ["form", "Which hotel should I book?"],
      ["plain", null],
      ["form", null],
      ["form", null],
      ["native", "Seat"],
    ],
  );
  // Answers whose text holds a private value are not shown whole; a clean one is.
  const [train, tram] = shown;
  const answer = (
    id: string | undefined,
    revision: number | undefined,
    text: string,
  ) =>
    client.post(`${api}/decisions/${id}/answer`, {
      commandId: randomUUID(),
      expectedRevision: revision,
      answers: { answer: { optionIds: [], text } },
    });
  assert.equal(
    (await answer(train?.id, train?.revision, "The 9:15")).status,
    200,
  );
  assert.equal(
    (await answer(tram?.id, tram?.revision, "The label tram")).status,
    200,
  );
  const answered = (await read.thread(client, opened.id)).decisions;
  assert.deepEqual(
    answered.slice(0, 2).map((d) => [d.status, d.question, d.answers]),
    [
      [
        "answered",
        "Which train should I take?",
        { answer: { optionIds: [], text: "The 9:15" } },
      ],
      ["answered", null, null],
    ],
  );
});

const animals = [
  "Quokka",
  "wombat",
  "Numbat",
  "Bilby",
  "Dingo",
  "Emu",
  "Koala",
  "kiwi",
];

/**
 * A clean question, then one holding each private value in a different field the agent writes:
 * an option label, an option id, an option description, a question description, a free-text
 * preselection, a plain prompt, a question label and a question id.
 */
async function askedWithPrivateField(setup: Setup) {
  const { fixture, client } = setup;
  const opened = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).json(),
  ).thread;
  await until(() => fixture.runtime.turns === 1);
  const [form] = hotel.form.questions;
  const one = (question: Record<string, unknown>) => ({
    form: { ...hotel.form, questions: [{ ...form, ...question }] },
  });
  const [station, harbour] = form!.options;
  for (const args of [
    { question: "Which train should I take?" },
    one({ options: [{ ...station, label: "Station Quokka" }, harbour] }),
    one({
      options: [{ ...station, id: "wombat" }, harbour],
      recommended: ["wombat"],
    }),
    one({ options: [{ ...station, description: "Numbat nearby." }, harbour] }),
    one({ description: "A Bilby is nearby." }),
    {
      form: {
        version: 1,
        questions: [
          {
            id: "note",
            kind: "free-text",
            label: "Anything else I should know?",
            required: false,
            preselected: "Dingo",
          },
        ],
      },
    },
    { question: "Which Emu should I take?" },
    one({ label: "Which Koala hotel?" }),
    one({ id: "kiwi" }),
  ])
    assert.equal((await fixture.runtime.ask(1, args)).success, true);
  return opened.id;
}

async function assertOnlyCleanShown(client: Client, threadId: string) {
  assert.deepEqual(
    (await read.thread(client, threadId)).decisions.map((d) => d.question),
    ["Which train should I take?", ...animals.map(() => null)],
  );
}

test("a question holding a private value in any field the agent wrote is withheld once those values become private", async (t) => {
  const setup = await started(t);
  const threadId = await askedWithPrivateField(setup);
  await setup.fixture.secret(...animals);
  await assertOnlyCleanShown(setup.client, threadId);
});

test("a question captured holding a private value stays withheld after that value is rotated away", async (t) => {
  const setup = await started(t);
  await setup.fixture.secret(...animals);
  const threadId = await askedWithPrivateField(setup);
  await setup.fixture.secret("unrelated");
  await assertOnlyCleanShown(setup.client, threadId);
});

test("a string over the display bound is not intact, and one at it is", () => {
  assert.equal(intact(["x".repeat(16000)], []), true);
  assert.equal(intact(["x".repeat(16001)], []), false);
});

const checked = [
  {
    kind: "fact",
    label: "Unit tests",
    value: "All 40 pass",
    status: "ok",
    checkedAt: "2026-12-15T09:00:00+00:00",
  },
  { kind: "fact", label: "Coverage", value: "81 percent", status: "warn" },
  { kind: "fact", label: "Lint", value: "3 errors", status: "fail" },
  {
    kind: "source",
    label: "Release notes",
    url: "https://example.com/notes",
    quote: "Ships on Thursday.",
  },
];

/** A thread whose agent's first turn is running, for asking in. */
async function runningTurn({ fixture, client }: Setup) {
  const opened = assistantThreadResponseSchema.parse(
    await (
      await client.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Ship it",
      })
    ).json(),
  ).thread;
  await until(() => fixture.runtime.turns === 1);
  return opened;
}

const evidenceBodies = (setup: Setup, threadId: string) =>
  Promise.all(
    [`${api}/today`, `${api}/inbox`, `${api}/threads/${threadId}`].map(
      async (path) => (await setup.client.get(path)).text(),
    ),
  );

test("evidence an agent attaches is refused naming the field, and a refused ask stores nothing", async (t) => {
  const setup = await started(t);
  await runningTurn(setup);
  const ask = (evidence: unknown, extra: Record<string, unknown> = {}) =>
    setup.fixture.runtime.ask(1, {
      question: "Ship it?",
      evidence,
      ...extra,
    });
  const fact = { kind: "fact", label: "Tests", value: "pass" };
  for (const [evidence, field] of [
    [
      [{ kind: "source", label: "x", url: "javascript:alert(1)" }],
      "evidence.0.url",
    ],
    [
      [{ kind: "source", label: "x", url: "data:text/html,hi" }],
      "evidence.0.url",
    ],
    [[{ kind: "source", label: "x", url: "/relative" }], "evidence.0.url"],
    [
      [{ kind: "source", label: "x", quote: "q".repeat(501) }],
      "evidence.0.quote",
    ],
    [Array.from({ length: 9 }, () => fact), "evidence"],
    [[{ kind: "link", label: "x" }], "evidence.0.kind"],
    [[{ ...fact, extra: true }], "evidence.0"],
    [[{ ...fact, status: "great" }], "evidence.0.status"],
    [[{ ...fact, checkedAt: "yesterday" }], "evidence.0.checkedAt"],
  ] as const) {
    const result = await ask(evidence);
    assert.equal(result.success, false, JSON.stringify(evidence));
    assert.match(result.text, new RegExp(`${field.replaceAll(".", "\\.")}:`));
    assert.match(result.text, /^Request refused\./);
  }
  assert.equal(
    setup.fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("evidence reads back whole on the thread, Today and the Inbox, and a decision without it reads none", async (t) => {
  const setup = await started(t);
  const { client, fixture } = setup;
  const opened = await runningTurn(setup);
  assert.equal(
    (
      await fixture.runtime.ask(1, {
        question: "Ship it?",
        evidence: checked,
      })
    ).success,
    true,
  );
  assert.equal(
    (await fixture.runtime.ask(1, { question: "Ship it tomorrow?" })).success,
    true,
  );
  // A row from before the migration has a NULL column, as one without evidence does.
  assert.equal(
    fixture.db
      .prepare("SELECT COUNT(*) AS n FROM questions WHERE evidence IS NULL")
      .get()!.n,
    1,
  );
  const shown = (decisions: AssistantDecision[]) =>
    decisions.map((d) => [d.question, d.evidence]);
  const expected = [
    ["Ship it?", checked],
    ["Ship it tomorrow?", []],
  ];
  assert.deepEqual(
    shown((await read.thread(client, opened.id)).decisions),
    expected,
  );
  assert.deepEqual(shown((await read.today(client)).decisions), expected);
});

test("a decision withheld for a secret in its evidence shows no evidence anywhere", async (t) => {
  const secret = "vault code 7731-alpha-quartz";
  const withSecret = [
    ...checked,
    { kind: "fact", label: "Key", value: `rotated to ${secret}` },
  ];
  const strings = ["Unit tests", "Release notes", "Ships on Thursday."];
  const assertWithheld = async (setup: Setup, threadId: string) => {
    for (const body of await evidenceBodies(setup, threadId)) {
      assert.ok(!body.includes(secret));
      for (const s of strings) assert.ok(!body.includes(s), s);
    }
    const decision = (await read.thread(setup.client, threadId)).decisions[0]!;
    assert.deepEqual(
      [decision.question, decision.form, decision.evidence],
      [null, null, []],
    );
  };
  // Captured holding the secret.
  const captured = await started(t);
  await captured.fixture.secret(secret);
  const first = await runningTurn(captured);
  assert.equal(
    (
      await captured.fixture.runtime.ask(1, {
        question: "Ship it?",
        evidence: withSecret,
      })
    ).success,
    true,
  );
  await assertWithheld(captured, first.id);
  // Passing at capture, then excluded.
  const later = await started(t);
  const second = await runningTurn(later);
  await later.fixture.runtime.ask(1, {
    question: "Ship it?",
    evidence: withSecret,
  });
  assert.equal(
    (await read.thread(later.client, second.id)).decisions[0]!.evidence.length,
    5,
  );
  await later.fixture.secret(secret);
  await assertWithheld(later, second.id);
  // Stored evidence that does not parse is withheld, never shown.
  const planted = await started(t);
  const third = await runningTurn(planted);
  await planted.fixture.runtime.ask(1, {
    question: "Ship it?",
    evidence: checked,
  });
  planted.fixture.db
    .prepare("UPDATE questions SET evidence = ?")
    .run(JSON.stringify([{ kind: "source", label: "x", url: "javascript:1" }]));
  const decision = (await read.thread(planted.client, third.id)).decisions[0]!;
  assert.deepEqual([decision.question, decision.evidence], [null, []]);
});

test("an answer reads the clock once for the question, its reply's commit and its receipt", async (t) => {
  let now = Date.now();
  const fixture = await createFixture(t, undefined, () => ++now);
  const client = await sessionClient(await fixture.startWeb());
  await askedTwice({ fixture, client } as Setup);
  const train = (await read.today(client)).decisions[1]!;
  const commandId = randomUUID();
  await client.post(`${api}/decisions/${train.id}/answer`, {
    commandId,
    expectedRevision: train.revision,
    answers: { answer: { optionIds: [], text: "The 9:15" } },
  });
  assert.equal(
    fixture.db
      .prepare(
        "SELECT receipts.createdAt - questions.answeredAt AS gap FROM receipts JOIN questions ON questions.id = ? WHERE commandId = ?",
      )
      .get(train.id, commandId)!.gap,
    0,
  );
});
