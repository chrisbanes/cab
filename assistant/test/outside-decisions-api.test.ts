import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  assistantDecisionResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import {
  createFixture,
  type Fixture,
  sessionClient,
  until,
} from "./fixtures.js";

const api = "/api/assistant/v1";

/** A client holding a bearer credential issued with `scope`. */
function agent(
  fixture: Fixture,
  origin: string,
  name: string,
  scope: "read" | "read-write" = "read-write",
) {
  const { credential, token } = fixture.service.credentials.issue({
    name,
    scope,
  });
  const headers = { authorization: `Bearer ${token}` };
  return {
    id: credential.id,
    headers,
    post: (path: string, body: unknown) =>
      fetch(`${origin}${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    get: (path: string) => fetch(`${origin}${path}`, { headers }),
  };
}
type Agent = ReturnType<typeof agent>;

async function started(t: { after: (fn: () => unknown) => void }) {
  const fixture = await createFixture(t);
  const web = await fixture.startWeb();
  return {
    fixture,
    web,
    operator: await sessionClient(web),
    outside: agent(fixture, web.origin, "Build bot"),
  };
}

async function asked(
  client: Agent,
  body: Record<string, unknown>,
  status = 201,
) {
  const response = await client.post(`${api}/decisions`, {
    commandId: randomUUID(),
    ...body,
  });
  assert.equal(response.status, status);
  return assistantDecisionResponseSchema.parse(await response.json()).decision;
}

async function errorOf(response: Response) {
  return {
    status: response.status,
    body: (await response.json()) as unknown,
  };
}

const outsideRuns = (fixture: Fixture) =>
  fixture.db
    .prepare(
      "SELECT r.state, r.dispatchedAt FROM runs r JOIN outside_tasks o ON o.taskId = r.taskId",
    )
    .all()
    .map((row) => ({ ...row }));

const taskState = (fixture: Fixture, taskId: string) =>
  (
    fixture.db.prepare("SELECT state FROM tasks WHERE id = ?").get(taskId) as {
      state: string;
    }
  ).state;

test("an outside decision shows in Today under its own thread, named by its credential", async (t) => {
  const { fixture, operator, outside } = await started(t);
  const decision = await asked(outside, {
    question: "Ship the release tonight?",
    subject: "Release 4.2",
    // Due before the operator's next routine check: at risk at once.
    deadline: new Date(Date.now() + 5 * 60_000).toISOString(),
  });
  assert.equal(decision.status, "open");
  assert.equal(decision.question, "Ship the release tonight?");
  assert.deepEqual(decision.outside, {
    credentialId: outside.id,
    name: "Build bot",
  });
  assert.equal(decision.atRisk, true);

  const todayText = await (await operator.get(`${api}/today`)).text();
  const today = assistantTodayResponseSchema.parse(JSON.parse(todayText));
  assert.deepEqual(
    today.decisions.map((d) => [d.id, d.threadId, d.outside?.name, d.atRisk]),
    [[decision.id, decision.threadId, "Build bot", true]],
  );
  const threadText = await (
    await operator.get(`${api}/threads/${decision.threadId}`)
  ).text();
  const { thread } = assistantThreadResponseSchema.parse(
    JSON.parse(threadText),
  );
  // The subject is a private matching key: the new thread takes the question.
  assert.equal(thread.title, "Ship the release tonight?");
  const readText = await (
    await outside.get(`${api}/decisions/${decision.id}`)
  ).text();
  const inboxText = await (await operator.get(`${api}/inbox`)).text();
  for (const response of [
    JSON.stringify(decision),
    todayText,
    threadText,
    readText,
    inboxText,
  ])
    assert.equal(response.includes("Release 4.2"), false);
  assert.deepEqual(thread.messages, []);
  // The placeholder run is never shown.
  assert.deepEqual(
    thread.tasks.map((task) => [task.id, task.status, task.runs]),
    [[decision.taskId, "waiting", []]],
  );
  assert.equal(fixture.runtime.turns, 0);
});

test("a form, or a question with context, is asked as the ask tool asks it", async (t) => {
  const { outside } = await started(t);
  const withContext = await asked(outside, {
    question: "Which region should the canary use?",
    context: "Europe had an outage last week.",
  });
  assert.equal(withContext.kind, "form");
  assert.equal(
    withContext.form?.questions[0]?.description,
    "Europe had an outage last week.",
  );
  const form = await asked(outside, {
    form: {
      version: 1,
      questions: [
        {
          id: "region",
          kind: "single-choice",
          label: "Pick the canary region",
          required: true,
          customAllowed: false,
          options: [
            {
              id: "eu",
              label: "Europe",
              description: "Deploys to Europe first.",
            },
            {
              id: "us",
              label: "America",
              description: "Deploys to America first.",
            },
          ],
        },
      ],
    },
  });
  assert.equal(form.kind, "form");
  assert.equal(form.question, "Pick the canary region");
});

test("the ask tool's rules refuse a request and store nothing", async (t) => {
  const { fixture, outside } = await started(t);
  await fixture.secret("hunter2-private");
  for (const body of [
    { question: "Use hunter2-private as the release key?" },
    { question: "Deploy now?", subject: "Keys hunter2-private" },
    { question: "Deploy commit 3f2a9c1d now?" },
    { question: "Deploy now?", preparationMinutes: 5 },
    { question: "Deploy now?", subject: "two\nlines" },
    { question: "Deploy now?", form: { version: 1, questions: [] } },
  ]) {
    const response = await outside.post(`${api}/decisions`, {
      commandId: randomUUID(),
      ...body,
    });
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM threads").get()!.n,
    0,
  );
});

test("a replay returns the same decision; another request or credential under its key conflicts", async (t) => {
  const { fixture, web, outside } = await started(t);
  const body = {
    commandId: randomUUID(),
    question: "Merge the dependency bump?",
  };
  const first = await outside.post(`${api}/decisions`, body);
  assert.equal(first.status, 201);
  const decision = assistantDecisionResponseSchema.parse(
    await first.json(),
  ).decision;
  const replay = await outside.post(`${api}/decisions`, body);
  assert.equal(replay.status, 200);
  assert.equal(
    assistantDecisionResponseSchema.parse(await replay.json()).decision.id,
    decision.id,
  );
  const changed = await errorOf(
    await outside.post(`${api}/decisions`, {
      ...body,
      question: "Merge it now?",
    }),
  );
  const other = await errorOf(
    await agent(fixture, web.origin, "Other bot").post(
      `${api}/decisions`,
      body,
    ),
  );
  assert.equal(changed.status, 409);
  // Another credential learns only that the key is taken.
  assert.deepEqual(other, changed);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM outside_tasks").get()!.n,
    1,
  );
});

test("only the asking credential reads an outside decision; every other id is the same not-found", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const decision = await asked(outside, {
    question: "Rotate the staging key?",
  });
  const read = async (client: Agent, id: string) => {
    const response = await client.get(`${api}/decisions/${id}`);
    return response.status === 200
      ? assistantDecisionResponseSchema.parse(await response.json()).decision
      : errorOf(response);
  };
  assert.equal(
    ((await read(outside, decision.id)) as { status: string }).status,
    "open",
  );

  // A decision a cab task asked.
  const thread = assistantThreadResponseSchema.parse(
    await (
      await operator.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).json(),
  ).thread;
  await until(() => fixture.runtime.turns === 1);
  assert.equal(
    (await fixture.runtime.ask(1, { question: "Which train should I take?" }))
      .success,
    true,
  );
  const cabDecision = fixture.db
    .prepare("SELECT id FROM questions WHERE taskId = ?")
    .get(thread.tasks[0]!.id)!.id as string;

  const other = agent(fixture, web.origin, "Other bot");
  const notFound = await read(other, decision.id);
  assert.deepEqual(notFound, {
    status: 404,
    body: { error: { code: "not-found", message: "Not found." } },
  });
  assert.deepEqual(await read(outside, randomUUID()), notFound);
  assert.deepEqual(await read(outside, cabDecision), notFound);
  // A browser session has no credential to read it by.
  assert.equal(
    (await operator.get(`${api}/decisions/${decision.id}`)).status,
    403,
  );

  const answered = await operator.post(
    `${api}/decisions/${decision.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: [], text: "Yes, today" } },
    },
  );
  assert.equal(answered.status, 200);
  const now = (await read(outside, decision.id)) as typeof decision;
  assert.equal(now.status, "answered");
  assert.deepEqual(now.answers, {
    answer: { optionIds: [], text: "Yes, today" },
  });
});

test("answering or dismissing closes the outside task; a snooze keeps it open", async (t) => {
  const { fixture, operator, outside } = await started(t);
  const [answer, dismiss, snooze] = await Promise.all(
    ["Approve the invoice?", "Renew the domain?", "Book the venue?"].map(
      (question) => asked(outside, { question }),
    ),
  );
  assert.equal(
    (
      await operator.post(`${api}/decisions/${answer!.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: answer!.revision,
        answers: { answer: { optionIds: [], text: "Approved" } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await operator.post(`${api}/decisions/${dismiss!.id}/dismiss`, {
        commandId: randomUUID(),
        expectedRevision: dismiss!.revision,
      })
    ).status,
    200,
  );
  const until = Date.now() + 60 * 60_000;
  assert.equal(
    (
      await operator.post(`${api}/decisions/${snooze!.id}/snooze`, {
        commandId: randomUUID(),
        until,
      })
    ).status,
    200,
  );
  assert.equal(taskState(fixture, answer!.taskId), "done");
  assert.equal(taskState(fixture, dismiss!.taskId), "done");
  assert.equal(taskState(fixture, snooze!.taskId), "open");
  const read = async (id: string) =>
    assistantDecisionResponseSchema.parse(
      await (await outside.get(`${api}/decisions/${id}`)).json(),
    ).decision;
  assert.equal((await read(answer!.id)).status, "answered");
  assert.equal((await read(dismiss!.id)).status, "dismissed");
  const snoozed = await read(snooze!.id);
  assert.equal(snoozed.status, "open");
  assert.equal(snoozed.snoozedUntil, until);
  // No answer is carried to any run.
  assert.equal(fixture.runtime.turns, 0);
  assert.deepEqual(
    outsideRuns(fixture),
    Array(3).fill({ state: "done", dispatchedAt: null }),
  );
});

test("a decision goes in the thread named, or its credential's subject thread, or a new one", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const first = await asked(outside, {
    question: "Tag the build?",
    subject: "Nightly",
  });
  const again = await asked(outside, {
    question: "Publish the build?",
    subject: "Nightly",
  });
  assert.equal(again.threadId, first.threadId);
  const unsubjected = await asked(outside, { question: "Publish the build?" });
  assert.notEqual(unsubjected.threadId, first.threadId);
  // Another credential's identical subject is its own.
  const other = await asked(agent(fixture, web.origin, "Other bot"), {
    question: "Tag the build?",
    subject: "Nightly",
  });
  assert.notEqual(other.threadId, first.threadId);

  const thread = assistantThreadResponseSchema.parse(
    await (
      await operator.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).json(),
  ).thread;
  const named = await asked(outside, {
    question: "Book the flights?",
    subject: "Nightly",
    threadId: thread.id,
  });
  assert.equal(named.threadId, thread.id);
  // The subject follows its latest decision's thread.
  assert.equal(
    (await asked(outside, { question: "Book hotels?", subject: "Nightly" }))
      .threadId,
    thread.id,
  );
  const unknown = await outside.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Book the flights?",
    threadId: randomUUID(),
  });
  assert.equal(unknown.status, 404);
});

test("only an active read-write credential asks, and only an active one reads", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const decision = await asked(outside, { question: "Restart the database?" });
  const reader = agent(fixture, web.origin, "Reader", "read");
  assert.deepEqual(
    await errorOf(
      await reader.post(`${api}/decisions`, {
        commandId: randomUUID(),
        question: "Restart?",
      }),
    ),
    {
      status: 403,
      body: {
        error: {
          code: "insufficient-scope",
          message: "Credential scope does not allow this request.",
        },
      },
    },
  );
  const browser = await operator.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Restart?",
  });
  assert.equal(browser.status, 403);
  assert.equal(
    ((await browser.json()) as { error: { code: string } }).error.code,
    "forbidden",
  );

  fixture.service.credentials.revoke(outside.id);
  assert.equal(
    (
      await outside.post(`${api}/decisions`, {
        commandId: randomUUID(),
        question: "Restart?",
      })
    ).status,
    401,
  );
  assert.equal(
    (await outside.get(`${api}/decisions/${decision.id}`)).status,
    401,
  );
  // What it asked stays in Today, still named.
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(
    today.decisions.map((d) => d.outside?.name),
    ["Build bot"],
  );
});

test("a credential revoked while asking records nothing", async (t) => {
  const { fixture, outside } = await started(t);
  const assistant = fixture.service.assistant;
  const ask = assistant.askFromOutside.bind(assistant);
  assistant.askFromOutside = (credentialId, input, access, authorized) =>
    ask(credentialId, input, access, () => {
      fixture.service.credentials.revoke(outside.id);
      authorized();
    });
  const response = await outside.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Restart the database?",
  });
  assert.equal(response.status, 401);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("a restart never runs an outside task, and keeps its answer", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const open = await asked(outside, { question: "Approve the budget?" });
  const answered = await asked(outside, { question: "Approve the hire?" });
  assert.equal(
    (
      await operator.post(`${api}/decisions/${answered.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: answered.revision,
        answers: { answer: { optionIds: [], text: "Approved" } },
      })
    ).status,
    200,
  );
  await web.close();
  await fixture.reopen();
  const reopened = await fixture.startWeb();
  // The credential survives the restart and reads both decisions.
  const read = async (id: string) =>
    assistantDecisionResponseSchema.parse(
      await (
        await fetch(`${reopened.origin}${api}/decisions/${id}`, {
          headers: outside.headers,
        })
      ).json(),
    ).decision;
  assert.equal((await read(open.id)).status, "open");
  const kept = await read(answered.id);
  assert.equal(kept.status, "answered");
  assert.deepEqual(kept.answers, {
    answer: { optionIds: [], text: "Approved" },
  });
  // Recovery recorded no reply for the placeholders and started no turn.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fixture.runtime.turns, 0);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM messages").get()!.n,
    0,
  );
  assert.deepEqual(
    outsideRuns(fixture),
    Array(2).fill({ state: "done", dispatchedAt: null }),
  );
});

const evidence = [
  {
    kind: "fact",
    label: "Unit tests",
    value: "All 40 pass",
    status: "ok",
    checkedAt: "2026-12-15T09:00:00+00:00",
  },
  { kind: "fact", label: "Lint", value: "3 errors", status: "fail" },
  {
    kind: "source",
    label: "Release notes",
    url: "https://example.com/notes",
    quote: "Ships on Thursday.",
  },
];

test("an outside decision's evidence is stored, and read back by the credential, Today and its thread", async (t) => {
  const { outside, operator } = await started(t);
  const decision = await asked(outside, {
    question: "Ship the release?",
    evidence,
  });
  assert.deepEqual(decision.evidence, evidence);
  const read = assistantDecisionResponseSchema.parse(
    await (await outside.get(`${api}/decisions/${decision.id}`)).json(),
  ).decision;
  assert.deepEqual(read.evidence, evidence);
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(today.decisions[0]!.evidence, evidence);
  const thread = assistantThreadResponseSchema.parse(
    await (await operator.get(`${api}/threads/${decision.threadId}`)).json(),
  ).thread;
  assert.deepEqual(thread.decisions[0]!.evidence, evidence);
  assert.deepEqual(
    (await asked(outside, { question: "Ship it tomorrow?" })).evidence,
    [],
  );
});

test("outside evidence the ask tool refuses is a 400 naming the field, and stores nothing", async (t) => {
  const { fixture, outside } = await started(t);
  const fact = { kind: "fact", label: "Tests", value: "pass" };
  for (const [bad, field] of [
    [
      [{ kind: "source", label: "x", url: "javascript:alert(1)" }],
      "evidence.url",
    ],
    [
      [{ kind: "source", label: "x", url: "data:text/html,hi" }],
      "evidence.url",
    ],
    [
      [{ kind: "source", label: "x", quote: "q".repeat(501) }],
      "evidence.quote",
    ],
    [Array.from({ length: 9 }, () => fact), "evidence"],
    [[{ kind: "link", label: "x" }], "evidence.kind"],
    [[{ ...fact, extra: true }], "evidence"],
  ] as const) {
    const refused = await errorOf(
      await outside.post(`${api}/decisions`, {
        commandId: randomUUID(),
        question: "Ship it?",
        evidence: bad,
      }),
    );
    assert.equal(refused.status, 400);
    assert.ok(
      (
        refused.body as { error: { fieldPaths: string[] } }
      ).error.fieldPaths.includes(field),
      `${field} in ${JSON.stringify(refused.body)}`,
    );
  }
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("a secret in outside evidence is a 400 and stores nothing, and one excluded later withholds its evidence", async (t) => {
  const { fixture, outside, operator } = await started(t);
  await fixture.secret("hunter2-private");
  const refused = await outside.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Ship it?",
    evidence: [
      { kind: "fact", label: "Key", value: "rotated to hunter2-private" },
    ],
  });
  assert.equal(refused.status, 400);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  await fixture.secret("unrelated");
  const decision = await asked(outside, {
    question: "Ship it?",
    evidence: [
      { kind: "fact", label: "Key", value: "rotated to hunter2-private" },
    ],
  });
  assert.equal(decision.evidence.length, 1);
  await fixture.secret("hunter2-private");
  const bodies = [
    await (await outside.get(`${api}/decisions/${decision.id}`)).text(),
    await (await operator.get(`${api}/today`)).text(),
    await (await operator.get(`${api}/threads/${decision.threadId}`)).text(),
  ];
  for (const body of bodies) {
    assert.ok(!body.includes("hunter2-private"));
    assert.ok(!body.includes("rotated"));
  }
  assert.deepEqual(
    assistantDecisionResponseSchema.parse(JSON.parse(bodies[0]!)).decision
      .evidence,
    [],
  );
});
