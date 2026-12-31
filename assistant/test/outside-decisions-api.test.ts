import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  type AssistantDecision,
  assistantDecisionListResponseSchema,
  assistantDecisionResponseSchema,
  assistantInboxResponseSchema,
  assistantThreadResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { AssistantService } from "../server/service.js";
import { migrations, openDatabase, schemaVersion } from "../server/db.js";
import {
  cleanup,
  createFixture,
  FakeRuntime,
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
  apps: string[] = [],
) {
  const { credential, token } = fixture.service.credentials.issue({
    name,
    scope,
    apps,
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

async function started(
  t: { after: (fn: () => unknown) => void },
  /** The service's clock, when the test controls time. */
  now?: () => number,
) {
  const fixture = await createFixture(t, undefined, now);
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

test("a bearer credential cannot answer, dismiss or snooze a question, or snooze its thread", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const other = agent(fixture, web.origin, "Other bot");
  const own = await asked(outside, { question: "Ship the release tonight?" });
  const theirs = await asked(other, { question: "Renew the domain?" });
  const today = async () =>
    assistantTodayResponseSchema.parse(
      await (await operator.get(`${api}/today`)).json(),
    ).decisions;
  const before = await today();
  const rows = [own, theirs].map((d) => stored(fixture, d.id));
  const until = Date.now() + hour;
  const refused = async (path: string, body: Record<string, unknown>) => {
    const { status, body: reply } = await errorOf(
      await outside.post(`${api}${path}`, {
        commandId: randomUUID(),
        ...body,
      }),
    );
    assert.deepEqual(
      [status, (reply as { error: { code: string } }).error.code],
      [403, "forbidden"],
      path,
    );
  };

  for (const { id, threadId, revision: expectedRevision } of [own, theirs]) {
    await refused(`/decisions/${id}/answer`, {
      expectedRevision,
      answers: { answer: { optionIds: [], text: "Approved" } },
    });
    await refused(`/decisions/${id}/dismiss`, { expectedRevision });
    await refused(`/decisions/${id}/snooze`, { until });
    await refused(`/threads/${threadId}/snooze`, { until });
  }

  assert.deepEqual(
    [own, theirs].map((d) => stored(fixture, d.id)),
    rows,
  );
  assert.deepEqual(await today(), before);
  assert.deepEqual(
    await decisionOf(await outside.get(`${api}/decisions/${own.id}`)),
    own,
  );
  assert.deepEqual(
    await decisionOf(await other.get(`${api}/decisions/${theirs.id}`)),
    theirs,
  );
  // The signed-in operator still can.
  assert.equal(
    (
      await operator.post(`${api}/threads/${own.threadId}/snooze`, {
        commandId: randomUUID(),
        until,
      })
    ).status,
    200,
  );
});

test("a bearer credential cannot dismiss a Notice; its poster can still withdraw it", async (t) => {
  const { fixture, outside } = await started(t);
  const notice = await asked(outside, { notice: "Nightly backup finished" });
  const row = stored(fixture, notice.id);
  const dismissal = await outside.post(
    `${api}/decisions/${notice.id}/dismiss`,
    { commandId: randomUUID(), expectedRevision: notice.revision },
  );
  assert.equal(dismissal.status, 403);
  assert.deepEqual(stored(fixture, notice.id), row);
  const withdrawal = await outside.post(
    `${api}/decisions/${notice.id}/withdraw`,
    { commandId: randomUUID() },
  );
  assert.equal((await decisionOf(withdrawal)).status, "withdrawn");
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

const blocks = {
  // Kept as sent, spaces included.
  stopped: " The release job is paused. ",
  holdsUp: ["The 4.3 release", "Docs"],
};
const blocksOf = ({ stopped, holdsUp }: AssistantDecision) => ({
  stopped,
  holdsUp,
});

test("a question or form says what it blocks, read back everywhere, and an update changes or clears it", async (t) => {
  const { outside, operator } = await started(t);
  const form = {
    version: 1,
    questions: [
      { id: "answer", kind: "free-text", label: "Ship it?", required: true },
    ],
  };
  for (const content of [
    { question: "Ship it?" },
    { question: "Ship it?", context: "Staging is clean." },
    { form },
  ]) {
    const decision = await asked(outside, { ...content, ...blocks });
    assert.deepEqual(blocksOf(decision), blocks);
    const thread = assistantThreadResponseSchema.parse(
      await (await operator.get(`${api}/threads/${decision.threadId}`)).json(),
    ).thread;
    assert.deepEqual(blocksOf(thread.decisions[0]!), blocks);
    const today = assistantTodayResponseSchema.parse(
      await (await operator.get(`${api}/today`)).json(),
    );
    assert.deepEqual(blocksOf(today.decisions.at(-1)!), blocks);

    const changed = await decisionOf(
      await update(outside, decision.id, { ...content, holdsUp: ["Docs"] }),
    );
    assert.deepEqual(blocksOf(changed), {
      stopped: undefined,
      holdsUp: ["Docs"],
    });
    const cleared = await decisionOf(
      await update(outside, decision.id, content),
    );
    assert.ok(!("stopped" in cleared) && !("holdsUp" in cleared));
  }
});

test("what a question blocks outside its limits, holding a secret or on a Notice is refused by an ask and an update, changing nothing", async (t) => {
  const { fixture, outside } = await started(t);
  await fixture.secret("hunter2-private");
  const question = await asked(outside, { question: "Ship it?", ...blocks });
  const notice = await asked(outside, { notice: "Backup finished" });
  const before = [question, notice].map(({ id }) => stored(fixture, id));
  /** The refusal's error, from an ask and from an update of `id`. */
  const refusals = async (id: string, body: Record<string, unknown>) => {
    const responses = [
      await outside.post(`${api}/decisions`, {
        commandId: randomUUID(),
        ...body,
      }),
      await update(outside, id, body),
    ];
    return Promise.all(
      responses.map(async (response) => {
        assert.equal(response.status, 400, JSON.stringify(body));
        return (
          (await response.json()) as {
            error: { message: string; fieldPaths?: string[] };
          }
        ).error;
      }),
    );
  };
  for (const [field, bad] of [
    ["stopped", ""],
    ["stopped", "  "],
    ["stopped", "Two\nlines"],
    ["stopped", "x".repeat(201)],
    ["holdsUp", []],
    ["holdsUp", Array.from({ length: 6 }, () => "Docs")],
    ["holdsUp", ["Docs", " "]],
    ["holdsUp", ["Two\u2028lines"]],
    ["holdsUp", ["x".repeat(121)]],
  ] as const)
    for (const error of await refusals(question.id, {
      question: "Ship it?",
      [field]: bad,
    }))
      assert.deepEqual(error.fieldPaths, [field]);
  for (const secret of [
    { stopped: "hunter2-private expired" },
    { holdsUp: ["Docs", "hunter2-private rotation"] },
  ])
    await refusals(question.id, { question: "Ship it?", ...secret });
  // Refused whole, never trimmed to a value the secret check no longer matches.
  await fixture.secret("padded-private ");
  for (const secret of [
    { stopped: "padded-private " },
    { holdsUp: ["Docs", "padded-private "] },
  ])
    await refusals(question.id, { question: "Ship it?", ...secret });
  for (const field of ["stopped", "holdsUp"] as const)
    for (const error of await refusals(notice.id, {
      notice: "Backup finished",
      [field]: blocks[field],
    }))
      assert.match(error.message, new RegExp(`takes no ${field}`));
  assert.deepEqual(
    [question, notice].map(({ id }) => stored(fixture, id)),
    before,
  );
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    2,
  );
});

test("a value excluded later in what a question blocks, or an unreadable stored one, withholds the decision", async (t) => {
  const { fixture, outside, operator } = await started(t);
  const ids = [];
  for (const body of [
    { stopped: "hunter2-private expired" },
    { holdsUp: ["Docs", "hunter2-private rotation"] },
    { holdsUp: ["Docs"] },
  ])
    ids.push((await asked(outside, { question: "Ship it?", ...body })).id);
  await fixture.secret("hunter2-private");
  fixture.db
    .prepare("UPDATE questions SET holdsUp = '{' WHERE id = ?")
    .run(ids[2]!);
  const text = await (await operator.get(`${api}/today`)).text();
  assert.ok(!text.includes("hunter2-private"));
  const { decisions } = assistantTodayResponseSchema.parse(JSON.parse(text));
  assert.deepEqual(
    decisions.map((d) => [d.id, d.question, d.stopped, d.holdsUp]),
    ids.map((id) => [id, null, undefined, undefined]),
  );
});

test("a source its credential allows is stored and reads back with the links that open it, never its webhook", async (t) => {
  const { fixture, web, operator } = await started(t);
  const bot = agent(fixture, web.origin, "T3", "read-write", [
    "t3",
    "github",
    "web",
  ]);
  const t3 = await asked(bot, {
    question: "Merge the branch?",
    source: { app: "t3", environmentId: "env-1", threadId: "mcp:launch:ab12" },
  });
  assert.deepEqual(t3.source, {
    app: "t3",
    links: { app: "t3-thread://v2/env-1/mcp:launch:ab12", web: null },
  });
  await fixture.configure({
    agent: { runtime: "claude" },
    sources: { t3: { webUrl: "https://t3.example.ts.net/" } },
  });
  const read = assistantDecisionResponseSchema.parse(
    await (await bot.get(`${api}/decisions/${t3.id}`)).json(),
  ).decision;
  // T3's router decodes each path segment, so an id's own `:` or `%` is encoded.
  assert.equal(
    read.source?.links.web,
    "https://t3.example.ts.net/env-1/mcp%3Alaunch%3Aab12",
  );

  const github = await asked(bot, {
    question: "Approve the PR?",
    source: { app: "github", url: "https://github.com/o/r/pull/1" },
  });
  assert.deepEqual(github.source, {
    app: "github",
    links: { app: null, web: "https://github.com/o/r/pull/1" },
  });
  const site = await asked(bot, {
    question: "Pick a captain?",
    source: {
      app: "web",
      url: "http://127.0.0.1:3000/team",
      replyWebhook: "https://hooks.example.com/never-shown-hook",
    },
  });
  assert.deepEqual(site.source?.links, {
    app: null,
    web: "http://127.0.0.1:3000/team",
  });
  const bodies = [
    await (await bot.get(`${api}/decisions/${site.id}`)).text(),
    await (await operator.get(`${api}/today`)).text(),
    await (await operator.get(`${api}/threads/${site.threadId}`)).text(),
  ];
  for (const body of bodies) assert.ok(!body.includes("never-shown-hook"));
  assert.ok(bodies[1]!.includes("t3-thread://v2/env-1/mcp:launch:ab12"));
});

test("an ask naming an app its credential does not list is refused, saying why, and stores nothing", async (t) => {
  const { fixture, outside } = await started(t);
  const refused = await outside.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Merge the branch?",
    source: { app: "t3", environmentId: "env", threadId: "thread" },
  });
  assert.deepEqual(await errorOf(refused), {
    status: 403,
    body: {
      error: {
        code: "source-not-allowed",
        message:
          "This credential may not name t3 as a source. Let it name t3 in cab's Settings › Connected agents.",
      },
    },
  });
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  // A credential that lists no apps still asks without a source.
  assert.equal(
    (await asked(outside, { question: "Merge?" })).source,
    undefined,
  );
});

test("a source URL must be https, or loopback http for a web source, and hold no secret", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", [
    "t3",
    "github",
    "web",
  ]);
  await fixture.secret("hunter2-private");
  for (const source of [
    { app: "github", url: "http://127.0.0.1/pull/1" },
    { app: "web", url: "http://example.com/page" },
    {
      app: "web",
      url: "https://example.com",
      replyWebhook: "http://example.com/hook",
    },
    { app: "web", url: "javascript:alert(1)" },
    { app: "t3", environmentId: "env/../x", threadId: "t" },
    { app: "web", url: "https://example.com/?k=hunter2-private" },
  ]) {
    const response = await bot.post(`${api}/decisions`, {
      commandId: randomUUID(),
      question: "Go?",
      source,
    });
    assert.equal(response.status, 400, JSON.stringify(source));
  }
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  for (const url of ["http://localhost:8080/x", "http://[::1]/x"])
    assert.equal(
      (await asked(bot, { question: "Go?", source: { app: "web", url } }))
        .source?.links.web,
      url,
    );
});

test("a source URL is stored and linked as its absolute address", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", [
    "github",
    "web",
  ]);
  // Taken as is, `https:github.com/...` would resolve against cab's own origin.
  const github = await asked(bot, {
    question: "Approve the PR?",
    source: { app: "github", url: "https:github.com/o/r/pull/1" },
  });
  assert.equal(github.source?.links.web, "https://github.com/o/r/pull/1");
  await asked(bot, {
    question: "Pick one?",
    source: {
      app: "web",
      url: "HTTPS://Example.com/page",
      replyWebhook: "https:hooks.example.com/reply",
    },
  });
  const stored = fixture.db
    .prepare("SELECT source FROM outside_tasks WHERE source LIKE '%web%'")
    .get() as { source: string };
  assert.deepEqual(JSON.parse(stored.source), {
    app: "web",
    url: "https://example.com/page",
    replyWebhook: "https://hooks.example.com/reply",
  });
});

test("a source URL longer than 2048 characters once canonical is refused and stores nothing", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", ["web"]);
  // 1020 characters as sent; 6020 once its non-ASCII path is percent-encoded.
  const url = `https://example.com/${"é".repeat(1000)}`;
  const response = await bot.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Pick one?",
    source: { app: "web", url },
  });
  assert.equal(response.status, 400);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("a secret in a source URL as sent is refused and stores nothing, even when its canonical form hides it", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", ["web"]);
  await fixture.secret("Private-Host", "my secret");
  for (const url of [
    "https://Private-Host.example.com/page",
    "https://example.com/?q=my secret",
  ]) {
    const response = await bot.post(`${api}/decisions`, {
      commandId: randomUUID(),
      question: "Pick one?",
      source: { app: "web", url },
    });
    assert.equal(response.status, 400, url);
  }
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("a non-ASCII secret percent-encoded in a source URL is refused and stores nothing, despite malformed escapes", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", ["web"]);
  await fixture.secret("grüße secret");
  // Every UTF-8 byte encoded, after a stray %E9 in the same run of escapes.
  const encoded = [...new TextEncoder().encode("grüße secret")]
    .map((byte) => `%${byte.toString(16).padStart(2, "0")}`)
    .join("");
  const response = await bot.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Pick one?",
    source: { app: "web", url: `https://example.com/%zz/?q=%E9${encoded}` },
  });
  assert.equal(response.status, 400);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("a web source is left out of reads once its percent-decoded URL holds a secret", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", ["web"]);
  const decision = await asked(bot, {
    question: "Merge it?",
    source: { app: "web", url: "https://example.com/?q=%6D%79%20secret" },
  });
  const read = async () =>
    assistantDecisionResponseSchema.parse(
      await (await bot.get(`${api}/decisions/${decision.id}`)).json(),
    ).decision.source;
  assert.ok(await read());
  await fixture.secret("my secret");
  assert.equal(await read(), undefined);
});

test("a T3 source is left out of reads once its web link holds a secret", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "T3", "read-write", ["t3"]);
  await fixture.configure({
    agent: { runtime: "claude" },
    sources: { t3: { webUrl: "https://t3-private.example.ts.net" } },
  });
  const decision = await asked(bot, {
    question: "Merge it?",
    source: { app: "t3", environmentId: "env", threadId: "thread" },
  });
  const read = async () =>
    assistantDecisionResponseSchema.parse(
      await (await bot.get(`${api}/decisions/${decision.id}`)).json(),
    ).decision.source;
  assert.equal(
    (await read())?.links.web,
    "https://t3-private.example.ts.net/env/thread",
  );
  await fixture.secret("t3-private.example.ts.net");
  assert.equal(await read(), undefined);
});

test("a T3 source naming . or .. as an id, even percent-encoded, is refused and stores nothing", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "T3", "read-write", ["t3"]);
  for (const [environmentId, threadId] of [
    [".", "thread"],
    ["env", ".."],
    ["%2e", "thread"],
    ["env", "%2e%2e"],
    ["env", "%2E."],
    ["env", ".%2e"],
  ]) {
    const response = await bot.post(`${api}/decisions`, {
      commandId: randomUUID(),
      question: "Merge it?",
      source: { app: "t3", environmentId, threadId },
    });
    assert.equal(response.status, 400, `${environmentId}/${threadId}`);
  }
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  assert.equal(
    (
      await asked(bot, {
        question: "Merge it?",
        source: { app: "t3", environmentId: "env", threadId: "..thread" },
      })
    ).source?.links.app,
    "t3-thread://v2/env/..thread",
  );
});

const hour = 60 * 60_000;
const iso = (at: number) => new Date(at).toISOString();

/** A started service whose clock the test moves. */
async function clocked(t: { after: (fn: () => unknown) => void }) {
  const clock = { now: Date.parse("2026-12-14T09:00:00Z") };
  return { clock, ...(await started(t, () => clock.now)) };
}

const decisionOf = async (response: Response) =>
  assistantDecisionResponseSchema.parse(await response.json()).decision;

test("an outside decision's expiry must be later than now and no earlier than its deadline", async (t) => {
  const { fixture, clock, outside } = await clocked(t);
  for (const body of [
    { question: "Ship it?", expiresAt: iso(clock.now) },
    {
      question: "Ship it?",
      deadline: iso(clock.now + 2 * hour),
      expiresAt: iso(clock.now + hour),
    },
    { question: "Ship it?", expiresAt: "tomorrow" },
  ])
    assert.equal(
      (
        await outside.post(`${api}/decisions`, {
          commandId: randomUUID(),
          ...body,
        })
      ).status,
      400,
    );
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  const decision = await asked(outside, {
    question: "Ship it?",
    deadline: iso(clock.now + hour),
    expiresAt: iso(clock.now + hour),
  });
  assert.deepEqual(
    [
      decision.status,
      decision.deadline,
      decision.expiresAt,
      decision.withdrawReason,
    ],
    ["open", clock.now + hour, clock.now + hour, null],
  );
});

test("an expired outside decision reads withdrawn everywhere, across a restart, and refuses every change; a deadline alone never expires", async (t) => {
  const { fixture, clock, web, operator, outside } = await clocked(t);
  const expiring = await asked(outside, {
    question: "Hold the meeting room?",
    expiresAt: iso(clock.now + hour),
  });
  const overdue = await asked(outside, {
    question: "Approve the invoice?",
    deadline: iso(clock.now + hour),
  });
  // A snooze that outlasts the expiry does not keep it open.
  assert.equal(
    (
      await operator.post(`${api}/decisions/${expiring.id}/snooze`, {
        commandId: randomUUID(),
        until: clock.now + 2 * hour,
      })
    ).status,
    200,
  );
  clock.now += hour;
  const read = async (origin: string, id: string) =>
    decisionOf(
      await fetch(`${origin}${api}/decisions/${id}`, {
        headers: outside.headers,
      }),
    );
  const expired = await read(web.origin, expiring.id);
  assert.equal(expired.status, "withdrawn");
  assert.equal(expired.disposedAt, expiring.expiresAt);
  assert.equal(expired.withdrawReason, null);
  assert.notEqual(expired.revision, expiring.revision);
  // Nothing was written: the row is still open.
  assert.equal(
    fixture.db
      .prepare("SELECT status FROM questions WHERE id = ?")
      .get(expiring.id)!.status,
    "open",
  );

  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(
    [today.decisions.map((d) => d.id), today.snoozed.map((s) => s.decision.id)],
    [[overdue.id], []],
  );
  const { thread } = assistantThreadResponseSchema.parse(
    await (await operator.get(`${api}/threads/${expiring.threadId}`)).json(),
  );
  assert.deepEqual(
    thread.tasks.map((task) => [task.id, task.status]),
    [[expiring.taskId, "done"]],
  );
  for (const [action, body] of [
    [
      "answer",
      {
        expectedRevision: expiring.revision,
        answers: { answer: { optionIds: [], text: "Yes" } },
      },
    ],
    ["dismiss", { expectedRevision: expiring.revision }],
    ["snooze", { until: clock.now + hour }],
  ] as const)
    assert.deepEqual(
      await errorOf(
        await operator.post(`${api}/decisions/${expiring.id}/${action}`, {
          commandId: randomUUID(),
          ...body,
        }),
      ),
      {
        status: 409,
        body: {
          error: {
            code: "conflict",
            message:
              "Saved state conflicts with this request. Review before retrying.",
          },
        },
      },
    );

  // A fresh service on the same database reads it the same way.
  await web.close();
  await fixture.reopen();
  const reopened = await fixture.startWeb();
  assert.deepEqual(await read(reopened.origin, expiring.id), expired);

  // Past its deadline, a decision without an expiry stays open and answerable.
  const stillOpen = await read(reopened.origin, overdue.id);
  assert.equal(stillOpen.status, "open");
  const answer = await (await sessionClient(reopened)).post(
    `${api}/decisions/${overdue.id}/answer`,
    {
      commandId: randomUUID(),
      expectedRevision: stillOpen.revision,
      answers: { answer: { optionIds: [], text: "Approved" } },
    },
  );
  assert.equal(answer.status, 200);
});

test("an outside agent withdraws its open decision with a reason, keyed by its commandId", async (t) => {
  const { fixture, clock, operator, outside } = await clocked(t);
  const decision = await asked(outside, {
    question: "Restart the build agent?",
  });
  const commandId = randomUUID();
  const body = { commandId, reason: "  The build passed on retry.  " };
  const response = await outside.post(
    `${api}/decisions/${decision.id}/withdraw`,
    body,
  );
  assert.equal(response.status, 200);
  const withdrawn = await decisionOf(response);
  assert.deepEqual(
    [withdrawn.status, withdrawn.disposedAt, withdrawn.withdrawReason],
    ["withdrawn", clock.now, body.reason],
  );
  assert.notEqual(withdrawn.revision, decision.revision);
  assert.equal(taskState(fixture, decision.taskId), "done");
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(today.decisions, []);

  // A replay answers with it as it stands; another body under the key conflicts.
  clock.now += hour;
  const replay = await outside.post(
    `${api}/decisions/${decision.id}/withdraw`,
    body,
  );
  assert.equal(replay.status, 200);
  assert.deepEqual(await decisionOf(replay), withdrawn);
  assert.equal(
    (
      await outside.post(`${api}/decisions/${decision.id}/withdraw`, {
        commandId,
        reason: "Something else",
      })
    ).status,
    409,
  );
  // Withdrawing again keeps the first reason, and the operator can no longer answer.
  const again = await outside.post(`${api}/decisions/${decision.id}/withdraw`, {
    commandId: randomUUID(),
    reason: "Again",
  });
  assert.deepEqual(await decisionOf(again), withdrawn);
  assert.equal(
    (
      await operator.post(`${api}/decisions/${decision.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: decision.revision,
        answers: { answer: { optionIds: [], text: "Yes" } },
      })
    ).status,
    409,
  );
});

test("a withdraw reason that is an excluded value with outer space is refused as sent", async (t) => {
  const { fixture, outside } = await clocked(t);
  await fixture.secret("padded-private ");
  const decision = await asked(outside, {
    question: "Restart the build agent?",
  });
  const response = await outside.post(
    `${api}/decisions/${decision.id}/withdraw`,
    { commandId: randomUUID(), reason: "padded-private " },
  );
  const { status, body } = await errorOf(response);
  assert.deepEqual(
    [status, (body as { error: { code: string } }).error.code],
    [400, "invalid-input"],
  );
  assert.deepEqual(
    await decisionOf(await outside.get(`${api}/decisions/${decision.id}`)),
    decision,
  );
});

test("withdrawing a decision already answered, dismissed or expired returns it unchanged", async (t) => {
  const { clock, operator, outside } = await clocked(t);
  const [answered, dismissed, expiring] = await Promise.all(
    ["Approve the invoice?", "Renew the domain?", "Book the venue?"].map(
      (question) =>
        asked(outside, { question, expiresAt: iso(clock.now + hour) }),
    ),
  );
  assert.equal(
    (
      await operator.post(`${api}/decisions/${answered!.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: answered!.revision,
        answers: { answer: { optionIds: [], text: "Approved" } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await operator.post(`${api}/decisions/${dismissed!.id}/dismiss`, {
        commandId: randomUUID(),
        expectedRevision: dismissed!.revision,
      })
    ).status,
    200,
  );
  const settledAt = clock.now;
  // An answer committed before the expiry stands after it.
  clock.now += hour;
  const withdraw = async (id: string) => {
    const response = await outside.post(`${api}/decisions/${id}/withdraw`, {
      commandId: randomUUID(),
      reason: "No longer needed",
    });
    assert.equal(response.status, 200);
    return decisionOf(response);
  };
  const kept = await withdraw(answered!.id);
  assert.deepEqual(
    [kept.status, kept.disposedAt, kept.answers, kept.withdrawReason],
    [
      "answered",
      settledAt,
      { answer: { optionIds: [], text: "Approved" } },
      null,
    ],
  );
  const stillDismissed = await withdraw(dismissed!.id);
  assert.deepEqual(
    [
      stillDismissed.status,
      stillDismissed.disposedAt,
      stillDismissed.withdrawReason,
    ],
    ["dismissed", settledAt, null],
  );
  const expired = await withdraw(expiring!.id);
  assert.deepEqual(
    [expired.status, expired.disposedAt, expired.withdrawReason],
    ["withdrawn", expiring!.expiresAt, null],
  );
});

test("a withdraw reason must be one short line without a secret", async (t) => {
  const { fixture, outside } = await started(t);
  await fixture.secret("hunter2-private");
  const decision = await asked(outside, {
    question: "Restart the build agent?",
  });
  for (const reason of [
    "key hunter2-private leaked",
    "two\nlines",
    "   ",
    "x".repeat(201),
  ])
    assert.equal(
      (
        await outside.post(`${api}/decisions/${decision.id}/withdraw`, {
          commandId: randomUUID(),
          reason,
        })
      ).status,
      400,
      reason,
    );
  const read = await decisionOf(
    await outside.get(`${api}/decisions/${decision.id}`),
  );
  assert.equal(read.status, "open");
  // A reason excluded after it was given is not shown.
  const withdrawn = await decisionOf(
    await outside.post(`${api}/decisions/${decision.id}/withdraw`, {
      commandId: randomUUID(),
      reason: "Rotated to hunter3-private",
    }),
  );
  assert.equal(withdrawn.withdrawReason, "Rotated to hunter3-private");
  await fixture.secret("hunter3-private");
  const redacted = await (
    await outside.get(`${api}/decisions/${decision.id}`)
  ).text();
  assert.ok(!redacted.includes("hunter3-private"));
  assert.equal(
    assistantDecisionResponseSchema.parse(JSON.parse(redacted)).decision
      .withdrawReason,
    null,
  );
});

test("only the asking read-write credential withdraws; every other decision is the same not-found", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const decision = await asked(outside, {
    question: "Rotate the staging key?",
  });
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
    fixture.runtime.ask(1, { question: "Which train should I take?" }).success,
    true,
  );
  const cabDecision = fixture.db
    .prepare("SELECT id FROM questions WHERE taskId = ?")
    .get(thread.tasks[0]!.id)!.id as string;
  const withdraw = (client: Agent, id: string) =>
    client.post(`${api}/decisions/${id}/withdraw`, { commandId: randomUUID() });
  const notFound = {
    status: 404,
    body: { error: { code: "not-found", message: "Not found." } },
  };
  const other = agent(fixture, web.origin, "Other bot");
  assert.deepEqual(await errorOf(await withdraw(other, decision.id)), notFound);
  assert.deepEqual(
    await errorOf(await withdraw(outside, randomUUID())),
    notFound,
  );
  assert.deepEqual(
    await errorOf(await withdraw(outside, cabDecision)),
    notFound,
  );
  const reader = agent(fixture, web.origin, "Reader", "read");
  assert.equal((await withdraw(reader, decision.id)).status, 403);
  assert.equal(
    (
      await operator.post(`${api}/decisions/${decision.id}/withdraw`, {
        commandId: randomUUID(),
      })
    ).status,
    403,
  );
  const read = await decisionOf(
    await outside.get(`${api}/decisions/${decision.id}`),
  );
  assert.equal(read.status, "open");
});

/** Posts an update of decision `id` under a fresh command id unless `body` names one. */
const update = (
  client: Pick<Agent, "post">,
  id: string,
  body: Record<string, unknown> = { question: "Changed?" },
) =>
  client.post(`${api}/decisions/${id}/update`, {
    commandId: randomUUID(),
    ...body,
  });

/** The decision's stored row, to show that a refusal wrote nothing. */
const stored = (fixture: Fixture, id: string) => ({
  ...fixture.db.prepare("SELECT * FROM questions WHERE id = ?").get(id),
});

test("an outside agent updates its open decision in place: one card, the same thread, and a new revision that refuses the old one's answers", async (t) => {
  const { fixture, clock, web, operator } = await clocked(t);
  const outside = agent(fixture, web.origin, "Build bot", "read-write", [
    "web",
  ]);
  const decision = await asked(outside, {
    question: "Ship 4.2 tonight?",
    context: "Staging is clean.",
    subject: "Release",
    source: { app: "web", url: "https://example.com/release" },
    deadline: iso(clock.now + 48 * hour),
    preparationMinutes: 30,
    expiresAt: iso(clock.now + 72 * hour),
    evidence: [{ kind: "fact", label: "Tests", value: "411 passed" }],
  });
  assert.equal(decision.updatedAt, undefined);

  clock.now += hour;
  const commandId = randomUUID();
  const body = {
    commandId,
    form: {
      version: 1,
      questions: [
        {
          id: "answer",
          kind: "single-choice",
          label: "Ship 4.3 tonight?",
          description: "4.3 replaces 4.2.",
          required: true,
          customAllowed: false,
          options: [
            { id: "ship", label: "Ship 4.3", description: "Releases it now." },
            { id: "hold", label: "Hold it", description: "Keeps 4.1 live." },
          ],
        },
      ],
    },
    evidence: [{ kind: "fact", label: "Tests", value: "412 passed" }],
  };
  const response = await update(outside, decision.id, body);
  assert.equal(response.status, 200);
  const updated = await decisionOf(response);
  // Every content field is replaced, so the deadline and expiry left out are cleared.
  assert.deepEqual(updated, {
    ...decision,
    revision: updated.revision,
    question: "Ship 4.3 tonight?",
    form: updated.form,
    evidence: body.evidence,
    updatedAt: clock.now,
    deadline: null,
    preparationMinutes: 0,
    expiresAt: null,
  });
  assert.deepEqual(
    updated.form?.questions.map((q) => q.kind === "single-choice" && q.options),
    [body.form.questions[0]!.options],
  );
  assert.notEqual(updated.revision, decision.revision);
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(today.decisions, [updated]);

  // A replay changes nothing; another body, decision or kind of command under its key conflicts.
  clock.now += hour;
  const row = stored(fixture, decision.id);
  const replay = await update(outside, decision.id, body);
  assert.equal(replay.status, 200);
  assert.deepEqual(await decisionOf(replay), updated);
  assert.equal(
    (await update(outside, decision.id, { commandId, question: "Other?" }))
      .status,
    409,
  );
  assert.equal(
    (
      await outside.post(`${api}/decisions/${decision.id}/withdraw`, {
        commandId,
      })
    ).status,
    409,
  );
  assert.deepEqual(stored(fixture, decision.id), row);

  // What the operator saw before the update can be neither answered nor dismissed.
  const answers = { answer: { optionIds: ["ship"], text: "" } };
  for (const [action, extra] of [
    ["answer", { answers }],
    ["dismiss", {}],
  ] as const)
    assert.equal(
      (
        await operator.post(`${api}/decisions/${decision.id}/${action}`, {
          commandId: randomUUID(),
          expectedRevision: decision.revision,
          ...extra,
        })
      ).status,
      409,
      action,
    );
  assert.deepEqual(stored(fixture, decision.id), row);
  assert.equal(
    (
      await operator.post(`${api}/decisions/${decision.id}/answer`, {
        commandId: randomUUID(),
        expectedRevision: updated.revision,
        answers,
      })
    ).status,
    200,
  );
  // The update's replay still answers once the decision is settled, as it now stands.
  assert.equal(
    (await decisionOf(await update(outside, decision.id, body))).status,
    "answered",
  );
  // The subject was kept: the next ask with it goes in the same thread.
  assert.equal(
    (await asked(outside, { question: "Tag it?", subject: "Release" }))
      .threadId,
    decision.threadId,
  );
});

test("an update keeps the operator's snooze", async (t) => {
  const { clock, operator, outside } = await clocked(t);
  const decision = await asked(outside, { question: "Book the venue?" });
  const until = clock.now + 2 * hour;
  assert.equal(
    (
      await operator.post(`${api}/decisions/${decision.id}/snooze`, {
        commandId: randomUUID(),
        until,
      })
    ).status,
    200,
  );
  assert.equal(
    (await decisionOf(await update(outside, decision.id))).snoozedUntil,
    until,
  );
});

test("updating an answered, dismissed, withdrawn or expired decision is refused, saying why, and changes nothing", async (t) => {
  const { fixture, clock, operator, outside } = await clocked(t);
  const [answered, dismissed, withdrawn, expired] = await Promise.all(
    [
      "Approve the invoice?",
      "Renew the domain?",
      "Retry the job?",
      "Book it?",
    ].map((question) =>
      asked(outside, { question, expiresAt: iso(clock.now + hour) }),
    ),
  );
  for (const [client, id, action, body] of [
    [
      operator,
      answered!.id,
      "answer",
      {
        expectedRevision: answered!.revision,
        answers: { answer: { optionIds: [], text: "Approved" } },
      },
    ],
    [
      operator,
      dismissed!.id,
      "dismiss",
      { expectedRevision: dismissed!.revision },
    ],
    [outside, withdrawn!.id, "withdraw", {}],
  ] as const)
    assert.equal(
      (
        await client.post(`${api}/decisions/${id}/${action}`, {
          commandId: randomUUID(),
          ...body,
        })
      ).status,
      200,
    );
  clock.now += hour;
  for (const [decision, why] of [
    [answered!, "was answered"],
    [dismissed!, "was dismissed"],
    [withdrawn!, "was withdrawn"],
    [expired!, "has expired"],
  ] as const) {
    const row = stored(fixture, decision.id);
    assert.deepEqual(await errorOf(await update(outside, decision.id)), {
      status: 409,
      body: {
        error: {
          code: "conflict",
          message: `This decision ${why}, so it can't be updated. Ask a new decision instead.`,
        },
      },
    });
    assert.deepEqual(stored(fixture, decision.id), row);
  }
});

test("an update follows the ask's rules, takes no thread, subject or source, and a refused one changes nothing", async (t) => {
  const { fixture, clock, outside } = await clocked(t);
  await fixture.secret("hunter2-private");
  const decision = await asked(outside, { question: "Rotate the key?" });
  const row = stored(fixture, decision.id);
  for (const body of [
    {},
    { question: "Two\nlines?" },
    { question: "x".repeat(121) },
    { question: "Rotate it?", preparationMinutes: 5 },
    { question: "Rotate it?", expiresAt: iso(clock.now) },
    {
      question: "Rotate it?",
      deadline: iso(clock.now + 2 * hour),
      expiresAt: iso(clock.now + hour),
    },
    { question: "Rotate hunter2-private?" },
    {
      question: "Rotate it?",
      evidence: [{ kind: "fact", label: "Key", value: "hunter2-private" }],
    },
    { question: "Rotate it?", subject: "Keys" },
    { question: "Rotate it?", threadId: decision.threadId },
    {
      question: "Rotate it?",
      source: { app: "web", url: "https://example.com" },
    },
  ])
    assert.equal(
      (await update(outside, decision.id, body)).status,
      400,
      JSON.stringify(body),
    );
  assert.deepEqual(stored(fixture, decision.id), row);

  // A form over the 64 KiB other commands may take is accepted, as the ask accepts it.
  const form = {
    version: 1,
    questions: Array.from({ length: 10 }, (_, n) => ({
      id: `q${n}`,
      kind: "free-text",
      label: `Question ${n}?`,
      required: false,
      description: "x".repeat(9_000),
    })),
  };
  assert.ok(JSON.stringify(form).length > 64 * 1024);
  await asked(outside, { form });
  assert.equal((await update(outside, decision.id, { form })).status, 200);
});

test("an update is refused once its credential may no longer name the decision's source app, and changes nothing", async (t) => {
  const { fixture, web } = await started(t);
  const bot = agent(fixture, web.origin, "Bot", "read-write", ["github"]);
  const decision = await asked(bot, {
    question: "Approve the PR?",
    source: { app: "github", url: "https://github.com/o/r/pull/1" },
  });
  const row = stored(fixture, decision.id);
  fixture.service.credentials.setApps(bot.id, ["web"]);
  assert.deepEqual(await errorOf(await update(bot, decision.id)), {
    status: 403,
    body: {
      error: {
        code: "source-not-allowed",
        message:
          "This credential may not name github as a source. Let it name github in cab's Settings › Connected agents.",
      },
    },
  });
  assert.deepEqual(stored(fixture, decision.id), row);
  fixture.service.credentials.setApps(bot.id, ["github"]);
  assert.equal((await update(bot, decision.id)).status, 200);
});

test("only the asking read-write credential updates, checked as it writes; every other decision is the same not-found", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const decision = await asked(outside, { question: "Rotate the key?" });
  const row = stored(fixture, decision.id);
  await operator.post(`${api}/threads`, {
    commandId: randomUUID(),
    text: "Plan the trip",
  });
  await until(() => fixture.runtime.turns === 1);
  assert.equal(
    fixture.runtime.ask(1, { question: "Which train should I take?" }).success,
    true,
  );
  const cabDecision = fixture.db
    .prepare("SELECT id FROM questions WHERE id != ?")
    .get(decision.id)!.id as string;
  const notFound = {
    status: 404,
    body: { error: { code: "not-found", message: "Not found." } },
  };
  const other = agent(fixture, web.origin, "Other bot");
  for (const [client, id] of [
    [other, decision.id],
    [outside, randomUUID()],
    [outside, cabDecision],
  ] as const)
    assert.deepEqual(await errorOf(await update(client, id)), notFound);
  const reader = agent(fixture, web.origin, "Reader", "read");
  assert.equal((await update(reader, decision.id)).status, 403);
  assert.equal((await update(operator, decision.id)).status, 403);

  // Revoked between the request's check and its write: nothing is written.
  const assistant = fixture.service.assistant;
  const apply = assistant.updateFromOutside.bind(assistant);
  assistant.updateFromOutside = (id, credentialId, input, access, authorized) =>
    apply(id, credentialId, input, access, () => {
      fixture.service.credentials.revoke(outside.id);
      authorized();
    });
  assert.equal((await update(outside, decision.id)).status, 401);
  assert.deepEqual(stored(fixture, decision.id), row);
});

test("a decision asked before updates existed survives the migration, never updated and blocking nothing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "assistant.sqlite");
  const before = migrations.findIndex((m) =>
    m.includes("ALTER TABLE questions ADD COLUMN updatedAt"),
  );
  const [threadId, taskId, runId, decisionId] = Array.from({ length: 4 }, () =>
    randomUUID(),
  );
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, before)) old.exec(migration);
  old.exec(`INSERT INTO threads (id, title, createdAt) VALUES ('${threadId}', 'Release', 1);
    INSERT INTO tasks (id, threadId, title, state, createdAt) VALUES ('${taskId}', '${threadId}', 'Release', 'open', 1);
    INSERT INTO runs (id, taskId, state, prompt, createdAt) VALUES ('${runId}', '${taskId}', 'done', '', 1);
    INSERT INTO questions (id, taskId, runId, kind, prompt, status, revision, createdAt, deadline)
      VALUES ('${decisionId}', '${taskId}', '${runId}', 'plain', 'Ship it?', 'open', 3, 1, 5);
    PRAGMA user_version = ${before};`);
  const read = "SELECT * FROM questions";
  const row = { ...old.prepare(read).get() };
  old.close();
  const db = openDatabase(file);
  cleanup(t, () => db.close());
  assert.equal(
    db.prepare("PRAGMA user_version").get()!.user_version,
    schemaVersion,
  );
  assert.deepEqual(
    db
      .prepare(read)
      .all()
      .map((r) => ({ ...r })),
    [
      {
        ...row,
        updatedAt: null,
        stopped: null,
        holdsUp: null,
        approvesMerge: null,
        snoozeRevision: 0,
      },
    ],
  );
  const service = await AssistantService.open({
    dataDir: dir,
    runtime: () => new FakeRuntime(),
    pushTransport: async () => undefined,
  });
  cleanup(t, () => service.close());
  const { decision } = await service.assistant.snoozeDecision(
    decisionId!,
    {
      commandId: randomUUID(),
      until: Date.now() + 3_600_000,
      expectedSnoozeRevision: 0,
    },
    service.access(),
    () => {},
  );
  assert.equal(decision.snoozeRevision, 1);
});

async function listed(client: Agent, query = "") {
  const response = await client.get(`${api}/decisions${query}`);
  assert.equal(response.status, 200);
  const list = assistantDecisionListResponseSchema.parse(await response.json());
  return { ids: list.decisions.map((d) => d.id), list };
}

test("an outside agent lists only its own decisions, open ones newest first unless it asks for all", async (t) => {
  const { fixture, clock, web, operator, outside } = await clocked(t);
  assert.equal(
    (
      await operator.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).status,
    201,
  );
  await until(() => fixture.runtime.turns === 1);
  // A decision a cab task asked is never listed.
  assert.equal(
    fixture.runtime.ask(1, { question: "Which train should I take?" }).success,
    true,
  );
  const other = agent(fixture, web.origin, "Other bot");
  const others = await asked(other, { question: "Restart the runner?" });
  const [answered, dismissed, withdrawn, expiring] = [
    await asked(outside, { question: "Approve the invoice?" }),
    await asked(outside, { question: "Renew the domain?" }),
    await asked(outside, { question: "Book the venue?" }),
    await asked(outside, {
      question: "Hold the meeting room?",
      expiresAt: iso(clock.now + hour),
    }),
  ];
  clock.now += 1;
  // Asked in the same millisecond: insertion order breaks the tie.
  const open = await asked(outside, { question: "Ship it?" });
  const sameTime = await asked(outside, { question: "Tag it?" });
  for (const [path, body] of [
    [
      `${answered!.id}/answer`,
      {
        expectedRevision: answered!.revision,
        answers: { answer: { optionIds: [], text: "Approved" } },
      },
    ],
    [`${dismissed!.id}/dismiss`, { expectedRevision: dismissed!.revision }],
  ] as const)
    assert.equal(
      (
        await operator.post(`${api}/decisions/${path}`, {
          commandId: randomUUID(),
          ...body,
        })
      ).status,
      200,
    );
  assert.equal(
    (
      await outside.post(`${api}/decisions/${withdrawn!.id}/withdraw`, {
        commandId: randomUUID(),
      })
    ).status,
    200,
  );
  clock.now += hour;

  const stillOpen = await listed(outside);
  assert.deepEqual(stillOpen.ids, [sameTime.id, open.id]);
  assert.equal(stillOpen.list.hasMore, false);
  assert.deepEqual((await listed(outside, "?status=open")).ids, stillOpen.ids);
  const all = await listed(outside, "?status=all");
  assert.deepEqual(
    all.list.decisions.map((d) => [d.id, d.status]),
    [
      [sameTime.id, "open"],
      [open.id, "open"],
      [expiring!.id, "withdrawn"],
      [withdrawn!.id, "withdrawn"],
      [dismissed!.id, "dismissed"],
      [answered!.id, "answered"],
    ],
  );
  assert.deepEqual((await listed(other, "?status=all")).ids, [others.id]);
  // A read credential lists too, and sees only its own: none.
  const reader = agent(fixture, web.origin, "Reader", "read");
  assert.deepEqual((await listed(reader, "?status=all")).ids, []);
  // A browser session has no credential to list by.
  assert.deepEqual(await errorOf(await operator.get(`${api}/decisions`)), {
    status: 403,
    body: { error: { code: "forbidden", message: "Request denied." } },
  });
});

test("an outside agent's decision list filters by subject and thread and stops at its limit", async (t) => {
  const { web, fixture, operator, outside } = await started(t);
  const first = await asked(outside, {
    question: "Ship 4.2?",
    subject: "Release 4.2",
  });
  const second = await asked(outside, {
    question: "Tag 4.2?",
    subject: "Release 4.2",
  });
  const named = await asked(outside, {
    question: "Write the notes?",
    threadId: first.threadId,
  });
  const elsewhere = await asked(outside, { question: "Rotate the keys?" });
  assert.equal(second.threadId, first.threadId);

  assert.deepEqual((await listed(outside, "?subject=Release+4.2")).ids, [
    second.id,
    first.id,
  ]);
  assert.deepEqual((await listed(outside, `?threadId=${first.threadId}`)).ids, [
    named.id,
    second.id,
    first.id,
  ]);
  assert.deepEqual(
    (
      await listed(
        outside,
        `?subject=Release+4.2&threadId=${elsewhere.threadId}`,
      )
    ).ids,
    [],
  );
  // Another credential's thread, or one cab started, lists nothing.
  const others = await asked(agent(fixture, web.origin, "Other bot"), {
    question: "Restart the runner?",
  });
  const internal = assistantThreadResponseSchema.parse(
    await (
      await operator.post(`${api}/threads`, {
        commandId: randomUUID(),
        text: "Plan the trip",
      })
    ).json(),
  ).thread;
  for (const threadId of [others.threadId, internal.id])
    assert.deepEqual((await listed(outside, `?threadId=${threadId}`)).ids, []);

  for (const [limit, ids, hasMore] of [
    ["1", [elsewhere.id], true],
    ["3", [elsewhere.id, named.id, second.id], true],
    ["4", [elsewhere.id, named.id, second.id, first.id], false],
    ["100", [elsewhere.id, named.id, second.id, first.id], false],
  ] as const) {
    const { list } = await listed(outside, `?limit=${limit}`);
    assert.deepEqual(
      [list.decisions.map((d) => d.id), list.hasMore],
      [ids, hasMore],
    );
  }

  for (const query of [
    "?status=closed",
    "?status=",
    "?limit=0",
    "?limit=101",
    "?limit=1.5",
    "?limit=01",
    "?limit=",
    "?threadId=not-a-uuid",
    "?subject=",
    `?subject=${"x".repeat(201)}`,
    "?subject=line%0Abreak",
    "?limit=2&limit=3",
    "?status=open&status=all",
    "?sort=newest",
  ]) {
    const { status, body } = await errorOf(
      await outside.get(`${api}/decisions${query}`),
    );
    assert.equal(status, 400, query);
    assert.equal(
      (body as { error: { code: string } }).error.code,
      "invalid-input",
      query,
    );
  }
});

test("a listed decision is redacted exactly as its single read is", async (t) => {
  const { fixture, outside } = await started(t);
  const decision = await asked(outside, {
    question: "Ship it?",
    evidence: [
      { kind: "fact", label: "Key", value: "rotated to hunter2-private" },
    ],
  });
  await fixture.secret("hunter2-private");
  const single = assistantDecisionResponseSchema.parse(
    await (await outside.get(`${api}/decisions/${decision.id}`)).json(),
  ).decision;
  assert.deepEqual(single.evidence, []);
  const { list } = await listed(outside);
  assert.deepEqual(list.decisions, [single]);
});

/** Posts a Notice as `client`, and returns the response. */
const post = (client: Agent, body: Record<string, unknown>) =>
  client.post(`${api}/decisions`, { commandId: randomUUID(), ...body });

test("a Notice shows in Today at once, asks nothing, and takes only a dismissal", async (t) => {
  const { fixture, clock, web, operator } = await clocked(t);
  const outside = agent(fixture, web.origin, "Backup bot", "read-write", [
    "web",
  ]);
  const evidence = [{ kind: "fact", label: "Size", value: "412 GB" }];
  const body = {
    commandId: randomUUID(),
    notice: "Nightly backup finished",
    context: "No files were skipped.",
    evidence,
    subject: "Backups",
    source: { app: "web", url: "https://example.com/backup" },
  };
  const created = await post(outside, body);
  assert.equal(created.status, 201);
  const notice = await decisionOf(created);
  assert.deepEqual(
    {
      kind: notice.kind,
      status: notice.status,
      question: notice.question,
      context: notice.context,
      form: notice.form,
      answers: notice.answers,
      evidence: notice.evidence,
      deadline: notice.deadline,
      atRisk: notice.atRisk,
      expiresAt: notice.expiresAt,
      outside: notice.outside,
      source: notice.source,
    },
    {
      kind: "notice",
      status: "open",
      question: body.notice,
      context: body.context,
      form: null,
      answers: null,
      evidence,
      deadline: null,
      atRisk: false,
      expiresAt: clock.now + 24 * hour,
      outside: { credentialId: outside.id, name: "Backup bot" },
      source: {
        app: "web",
        links: { app: null, web: "https://example.com/backup" },
      },
    },
  );
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(today.decisions, [notice]);

  // It is no decision: nothing waits on it, in its thread's task or the Inbox.
  const thread = assistantThreadResponseSchema.parse(
    await (await operator.get(`${api}/threads/${notice.threadId}`)).json(),
  ).thread;
  assert.deepEqual(
    [thread.title, thread.tasks.map((task) => task.status)],
    [body.notice, ["done"]],
  );
  const inbox = assistantInboxResponseSchema.parse(
    await (await operator.get(`${api}/inbox`)).json(),
  );
  assert.deepEqual(
    inbox.rows.map((row) => [row.threadId, row.openDecisions]),
    [[notice.threadId, 0]],
  );

  // A replay is the same Notice; another body under its key conflicts.
  clock.now += hour;
  const replay = await post(outside, body);
  assert.equal(replay.status, 200);
  assert.deepEqual(await decisionOf(replay), notice);
  assert.equal((await post(outside, { ...body, notice: "Other" })).status, 409);
  // Its subject groups it with this credential's other cards.
  assert.equal(
    (await asked(outside, { question: "Keep a copy?", subject: "Backups" }))
      .threadId,
    notice.threadId,
  );

  // It can be neither answered nor snoozed.
  const row = stored(fixture, notice.id);
  for (const [action, extra] of [
    [
      "answer",
      {
        expectedRevision: notice.revision,
        answers: { answer: { optionIds: [], text: "Thanks" } },
      },
    ],
    ["snooze", { until: clock.now + hour }],
  ] as const)
    assert.equal(
      (
        await operator.post(`${api}/decisions/${notice.id}/${action}`, {
          commandId: randomUUID(),
          ...extra,
        })
      ).status,
      400,
      action,
    );
  assert.deepEqual(stored(fixture, notice.id), row);
  assert.equal(
    (
      await operator.post(`${api}/decisions/${notice.id}/dismiss`, {
        commandId: randomUUID(),
        expectedRevision: notice.revision,
      })
    ).status,
    200,
  );
  assert.equal(
    (await decisionOf(await outside.get(`${api}/decisions/${notice.id}`)))
      .status,
    "dismissed",
  );
});

test("a Notice refuses a question's fields, a bad headline and a secret, and stores nothing", async (t) => {
  const { fixture, web, clock, outside } = await clocked(t);
  await fixture.secret("hunter2-private");
  const notice = "Backup finished";
  const deadline = iso(clock.now + hour);
  for (const extra of [
    { question: "Keep it?" },
    { options: [{ label: "Keep", effect: "Keeps it" }] },
    { recommended: "Keep" },
    { form: { version: 1, questions: [] } },
    { deadline },
    { deadline, preparationMinutes: 5 },
    { preparationMinutes: 5 },
    { notice: "" },
    { notice: "Two\nlines" },
    { notice: "x".repeat(121) },
    { notice: "Finished 0b9fd1c2" },
    { notice: "Backed up hunter2-private" },
    { context: "It holds hunter2-private." },
    { source: { app: "t3", environmentId: "e", threadId: ".." } },
  ])
    assert.equal(
      (await post(outside, { notice, ...extra })).status,
      400,
      JSON.stringify(extra),
    );
  // Nothing would ever call a Notice's webhook, even from an app its credential allows.
  const site = agent(fixture, web.origin, "Site", "read-write", ["web"]);
  const hooked = await errorOf(
    await post(site, {
      notice,
      source: {
        app: "web",
        url: "https://example.com/run",
        replyWebhook: "https://hooks.example.com/reply",
      },
    }),
  );
  assert.equal(hooked.status, 400);
  assert.match(JSON.stringify(hooked.body), /takes no replyWebhook/);
  assert.equal(
    (
      await post(outside, {
        notice,
        source: { app: "github", url: "https://github.com/o/r" },
      })
    ).status,
    403,
  );
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("a Notice expires 24 hours after it is posted, or when it says, at most 7 days ahead", async (t) => {
  const { fixture, clock, operator, outside } = await clocked(t);
  const notice = "Backup finished";
  for (const expiresAt of [
    clock.now,
    clock.now - 1,
    clock.now + 168 * hour + 1,
  ])
    assert.deepEqual(
      await errorOf(await post(outside, { notice, expiresAt: iso(expiresAt) })),
      {
        status: 400,
        body: {
          error: {
            code: "invalid-input",
            message:
              "A Notice's expiresAt must be later than now and at most 7 days ahead.",
          },
        },
      },
    );
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
  const longest = await decisionOf(
    await post(outside, { notice, expiresAt: iso(clock.now + 168 * hour) }),
  );
  assert.equal(longest.expiresAt, clock.now + 168 * hour);
  const daily = await decisionOf(await post(outside, { notice }));
  const today = async () =>
    assistantTodayResponseSchema
      .parse(await (await operator.get(`${api}/today`)).json())
      .decisions.map((d) => d.id);
  const read = async () =>
    decisionOf(await outside.get(`${api}/decisions/${daily.id}`));

  clock.now += 24 * hour - 1;
  assert.equal((await read()).status, "open");
  assert.deepEqual(await today(), [longest.id, daily.id]);
  clock.now += 1;
  // Expired, as any outside decision reads it: withdrawn at its expiry.
  const expired = await read();
  assert.deepEqual(
    [expired.status, expired.disposedAt, expired.withdrawReason],
    ["withdrawn", daily.expiresAt, null],
  );
  assert.deepEqual(await today(), [longest.id]);
});

test("only the credential that posted a Notice reads, lists, updates or withdraws it", async (t) => {
  const { fixture, web, operator, outside } = await started(t);
  const body = { commandId: randomUUID(), notice: "Backup finished" };
  const notice = await decisionOf(await post(outside, body));
  const other = agent(fixture, web.origin, "Other bot");
  const path = `${api}/decisions/${notice.id}`;
  const listed = async (client: Agent, query = "") =>
    assistantDecisionListResponseSchema.parse(
      await (await client.get(`${api}/decisions${query}`)).json(),
    ).decisions;
  assert.deepEqual(await listed(outside), [notice]);
  assert.deepEqual(await listed(other, "?status=all"), []);
  const row = stored(fixture, notice.id);
  for (const refused of [
    await other.get(path),
    await update(other, notice.id, { notice: "Changed" }),
    await other.post(`${path}/withdraw`, { commandId: randomUUID() }),
  ])
    assert.equal(refused.status, 404);
  // A replay under another credential learns only that the key is taken, and posts nothing.
  const replayed = await errorOf(await post(other, body));
  assert.equal(replayed.status, 409);
  assert.deepEqual(
    replayed,
    await errorOf(await post(outside, { ...body, notice: "Changed" })),
  );
  assert.deepEqual(await listed(other, "?status=all"), []);
  assert.equal((await operator.get(path)).status, 403);
  assert.equal(
    (await post(agent(fixture, web.origin, "Reader", "read"), { notice: "Hi" }))
      .status,
    403,
  );
  assert.deepEqual(stored(fixture, notice.id), row);
  const withdrawn = await decisionOf(
    await outside.post(`${path}/withdraw`, {
      commandId: randomUUID(),
      reason: "Posted twice",
    }),
  );
  assert.deepEqual(
    [withdrawn.status, withdrawn.withdrawReason],
    ["withdrawn", "Posted twice"],
  );
  assert.deepEqual(await listed(outside), []);
});

test("an update replaces an open Notice in place, and never turns it into a decision or back", async (t) => {
  const { fixture, clock, operator, outside } = await clocked(t);
  const notice = await decisionOf(
    await post(outside, {
      notice: "Backup running",
      context: "Half way.",
      expiresAt: iso(clock.now + 48 * hour),
    }),
  );
  clock.now += hour;
  const updated = await decisionOf(
    await update(outside, notice.id, { notice: "Backup finished" }),
  );
  // What is left out is cleared, so it expires 24 hours after the update.
  const { context: _context, ...kept } = notice;
  assert.deepEqual(updated, {
    ...kept,
    revision: updated.revision,
    question: "Backup finished",
    expiresAt: clock.now + 24 * hour,
    updatedAt: clock.now,
  });
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  assert.deepEqual(today.decisions, [updated]);

  const decision = await asked(outside, { question: "Keep it?" });
  const rows = [notice, decision].map(({ id }) => stored(fixture, id));
  for (const [id, body] of [
    [notice.id, { question: "Keep it?" }],
    [notice.id, { notice: "Late", expiresAt: iso(clock.now + 169 * hour) }],
    [notice.id, { notice: "Late", deadline: iso(clock.now + hour) }],
    [notice.id, { notice: "Late", subject: "Backups" }],
    [decision.id, { notice: "Kept" }],
  ] as const)
    assert.equal(
      (await update(outside, id, body)).status,
      400,
      JSON.stringify(body),
    );
  assert.deepEqual(
    [notice, decision].map(({ id }) => stored(fixture, id)),
    rows,
  );
  clock.now += 24 * hour;
  const late = await errorOf(
    await update(outside, notice.id, { notice: "Backup verified" }),
  );
  assert.deepEqual(late, {
    status: 409,
    body: {
      error: {
        code: "conflict",
        message:
          "This Notice has expired, so it can't be updated. Post a new Notice instead.",
      },
    },
  });
});

test("an outside decision asked before Notices existed survives the migration as a decision", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "assistant.sqlite");
  const before = migrations.findIndex((m) =>
    m.includes("ALTER TABLE outside_tasks ADD COLUMN notice"),
  );
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, before)) old.exec(migration);
  old.exec(`INSERT INTO threads (id, title, createdAt) VALUES ('th', 'Release', 1);
    INSERT INTO tasks (id, threadId, title, state, createdAt) VALUES ('ta', 'th', 'Release', 'open', 1);
    INSERT INTO credentials (id, name, scope, verifier, createdAt, expiresAt) VALUES ('c', 'Bot', 'read-write', 'v', 1, 2);
    INSERT INTO outside_tasks (taskId, credentialId, subject, source, createdAt)
      VALUES ('ta', 'c', 'Release', '{"app":"github","url":"https://github.com/o/r"}', 1);
    PRAGMA user_version = ${before};`);
  const read = "SELECT * FROM outside_tasks";
  const row = { ...old.prepare(read).get() };
  old.close();
  const db = openDatabase(file);
  cleanup(t, () => db.close());
  assert.equal(
    db.prepare("PRAGMA user_version").get()!.user_version,
    schemaVersion,
  );
  assert.deepEqual(
    db
      .prepare(read)
      .all()
      .map((r) => ({ ...r })),
    [{ ...row, notice: 0, repositoryTaskId: null }],
  );
});

test("Today names what was last answered in a decision's thread before it was asked, never a later, dismissed or withheld one", async (t) => {
  const { fixture, clock, operator, outside } = await clocked(t);
  const ask = (question: string) =>
    asked(outside, { question, subject: "Nightly" });
  const settle = async (
    decision: { id: string; revision: number },
    text: string | null,
  ) => {
    const response = await operator.post(
      `${api}/decisions/${decision.id}/${text === null ? "dismiss" : "answer"}`,
      {
        commandId: randomUUID(),
        expectedRevision: decision.revision,
        ...(text === null
          ? {}
          : { answers: { answer: { optionIds: [], text } } }),
      },
    );
    assert.equal(response.status, 200);
  };
  const earlier = async (id: string) =>
    assistantTodayResponseSchema
      .parse(await (await operator.get(`${api}/today`)).json())
      .decisions.find((d) => d.id === id)?.earlier;

  const first = await ask("Publish Monday's build?");
  const beside = await ask("Tag Monday's build?");
  clock.now += hour;
  await settle(first, "Yes, publish");
  // Asked before that answer: it did not come earlier.
  assert.equal(await earlier(beside.id), undefined);
  clock.now += hour;
  await settle(beside, null);
  clock.now += hour;
  const next = await ask("Publish Tuesday's build?");
  const shown = await earlier(next.id);
  assert.equal(shown?.decisionId, first.id);
  assert.equal(shown?.disposedAt, clock.now - 2 * hour);
  assert.deepEqual(shown?.answers, {
    answer: { optionIds: [], text: "Yes, publish" },
  });
  // A Notice asks nothing, and another thread has its own history.
  const notice = await asked(outside, {
    notice: "Tuesday's build passed",
    subject: "Nightly",
  });
  assert.equal(notice.threadId, first.threadId);
  assert.equal(await earlier(notice.id), undefined);
  const elsewhere = await asked(outside, { question: "Restart the database?" });
  assert.equal(await earlier(elsewhere.id), undefined);

  fixture.db
    .prepare("UPDATE questions SET withheld = 1 WHERE id = ?")
    .run(first.id);
  assert.equal(await earlier(next.id), undefined);
});

/** An ask whose T3 asker is owed a reply when the operator settles it. */
const owed = {
  question: "Ship it?",
  source: { app: "t3", environmentId: "env", threadId: "thread" },
};
const answers = { answer: { optionIds: [], text: "Yes" } };

test("an answer or dismissal that can't queue its reply records nothing", async (t) => {
  const { fixture, web, operator } = await started(t);
  const client = agent(fixture, web.origin, "T3", "read-write", ["t3"]);
  const { id, revision } = await asked(client, owed);
  fixture.db.exec(
    "CREATE TRIGGER no_reply BEFORE INSERT ON replies BEGIN SELECT RAISE(ABORT, 'no reply'); END",
  );
  for (const [action, body] of [
    ["answer", { answers }],
    ["dismiss", {}],
  ] as const) {
    const commandId = randomUUID();
    const response = await operator.post(`${api}/decisions/${id}/${action}`, {
      commandId,
      expectedRevision: revision,
      ...body,
    });
    assert.ok(response.status >= 500, `${action}: ${response.status}`);
    const row = fixture.db
      .prepare(
        "SELECT status, dismissedAt, (SELECT COUNT(*) FROM receipts WHERE commandId = ?) AS receipts FROM questions WHERE id = ?",
      )
      .get(commandId, id);
    assert.deepEqual(
      { ...row },
      { status: "open", dismissedAt: null, receipts: 0 },
    );
  }
});

test("an answer checks expiry, writes and records its receipt at one clock reading", async (t) => {
  let now = () => Date.now();
  const { fixture, web } = await started(t, () => now());
  const client = agent(fixture, web.origin, "T3", "read-write", ["t3"]);
  const expiresAt = Date.now() + 60_000;
  const { id, revision } = await asked(client, {
    ...owed,
    expiresAt: new Date(expiresAt).toISOString(),
  });
  const commandId = randomUUID();
  await fixture.service.assistant.answer(
    id,
    { commandId, expectedRevision: revision, answers },
    { exclusions: async () => [] },
    () => {
      // The first reading inside the transaction is just in time; any later one is too late.
      let reads = 0;
      now = () => (reads++ ? expiresAt : expiresAt - 1);
    },
  );
  const at = fixture.db
    .prepare(
      `SELECT q.answeredAt, c.createdAt AS receipt, r.createdAt AS reply
         FROM questions q JOIN replies r ON r.decisionId = q.id JOIN receipts c ON c.commandId = ?
        WHERE q.id = ?`,
    )
    .get(commandId, id)!;
  assert.deepEqual(Object.values(at), Array(3).fill(expiresAt - 1));
});
