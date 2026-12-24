import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  assistantDecisionResponseSchema,
  type AssistantRepositoryTask,
  assistantRepositoryListResponseSchema,
  assistantRepositoryResponseSchema,
  assistantRepositoryTaskResponseSchema,
  assistantRepositoryTasksResponseSchema,
  assistantT3ThreadListResponseSchema,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import { migrations, openDatabase, schemaVersion } from "../server/db.js";
import {
  createFixture,
  fakeRepositoryTools,
  recordingPush,
  sessionClient,
} from "./fixtures.js";

const api = "/api/assistant/v1";
const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const minute = 60_000;
const lead = "lead-thread";

/** A cab on fake `gh` and `t3` commands and a test clock, with an operator and an agent's credential. */
async function started(t: TestContext) {
  let now = Date.now();
  const tools = await fakeRepositoryTools(t);
  const f = await createFixture(
    t,
    { agent: { runtime: "claude" }, sources: tools.sources },
    () => now,
  );
  const web = await f.startWeb();
  const operator = await sessionClient(web);
  const { token } = f.service.credentials.issue({
    name: "Lead bot",
    scope: "read-write",
  });
  const headers = { authorization: `Bearer ${token}` };
  const agent = {
    get: (path: string) => fetch(`${web.origin}${path}`, { headers }),
    post: (path: string, body: unknown) =>
      fetch(`${web.origin}${path}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
  const s = {
    f,
    tools,
    operator,
    agent,
    get now() {
      return now;
    },
    advance: (ms: number) => (now += ms),
    async repository(name = "octo/alpha", settings: object = {}) {
      const response = await operator.post(`${api}/repositories`, {
        name,
        leadThread: lead,
        ...settings,
      });
      assert.equal(response.status, 200);
      return assistantRepositoryResponseSchema.parse(await response.json())
        .repository;
    },
    async add(body: object, status = 201) {
      const response = await agent.post(`${api}/repository-tasks`, {
        commandId: randomUUID(),
        repository: "octo/alpha",
        title: "Fix the sign",
        ...body,
      });
      assert.equal(response.status, status);
      return assistantRepositoryTaskResponseSchema.parse(await response.json())
        .task;
    },
    async update(id: string, body: object) {
      const response = await agent.post(
        `${api}/repository-tasks/${id}/update`,
        body,
      );
      assert.equal(response.status, 200);
      return assistantRepositoryTaskResponseSchema.parse(await response.json())
        .task;
    },
    /** What an agent reads back, once cab has read GitHub and T3. */
    async list(name = "octo/alpha") {
      const response = await agent.get(
        `${api}/repository-tasks?repository=${encodeURIComponent(name)}`,
      );
      assert.equal(response.status, 200);
      return assistantRepositoryTasksResponseSchema.parse(
        await response.json(),
      );
    },
    today: async () =>
      assistantTodayResponseSchema.parse(
        await (await operator.get(`${api}/today`)).json(),
      ),
  };
  return s;
}

test("only the operator's browser adds, changes or removes a repository; an agent may read them", async (t) => {
  const { agent, operator, repository } = await started(t);
  const settings = { leadThread: "mine", slots: 9, mergeWithoutAsking: true };
  const added = await repository();
  assert.equal(added.slots, 3);
  assert.equal(added.mergeWithoutAsking, false);
  for (const [path, body] of [
    ["", { name: "octo/beta", ...settings }],
    [`/${added.id}`, settings],
    [`/${added.id}/remove`, {}],
  ] as const)
    assert.equal(
      (await agent.post(`${api}/repositories${path}`, body)).status,
      403,
      path,
    );
  const read = assistantRepositoryListResponseSchema.parse(
    await (await agent.get(`${api}/repositories`)).json(),
  );
  assert.deepEqual(read.repositories, [added]);
  const changed = await operator.post(
    `${api}/repositories/${added.id}`,
    settings,
  );
  assert.equal(changed.status, 200);
  const { repository: after } = assistantRepositoryResponseSchema.parse(
    await changed.json(),
  );
  assert.equal(after.leadThread, "mine");
  assert.equal(after.slots, 9);
  assert.equal(after.mergeWithoutAsking, true);
});

test("a repository is added once by name, whatever its case, and only as owner/repo", async (t) => {
  const { operator, repository } = await started(t);
  await repository();
  for (const [name, status] of [
    ["OCTO/Alpha", 409],
    ["alpha", 400],
    ["octo/..", 400],
  ] as const)
    assert.equal(
      (await operator.post(`${api}/repositories`, { name, leadThread: lead }))
        .status,
      status,
      name,
    );
});

test("the local CLI adds a repository that the running service lists at once", async (t) => {
  const { f, operator } = await started(t);
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [cli, "repository", "add", ...args, "--data-dir", f.dataDir],
      { encoding: "utf8" },
    );
  const listed = async () =>
    assistantRepositoryListResponseSchema
      .parse(await (await operator.get(`${api}/repositories`)).json())
      .repositories.map(({ name, slots, mergeWithoutAsking }) => ({
        name,
        slots,
        mergeWithoutAsking,
      }));
  const before = f.service.changeKey();
  assert.equal(run("octo/alpha", "--lead", lead).status, 0);
  assert.notEqual(f.service.changeKey(), before);
  const flags = ["--merge-without-asking", "--slots", "5"];
  assert.equal(run("octo/beta", "--lead", lead, ...flags).status, 0);
  for (const [args, status] of [
    [["OCTO/Alpha", "--lead", lead], 1],
    [["octo/gamma", "--lead", lead, "--slots", "x"], 1],
    [["octo/gamma"], 2],
  ] as const)
    assert.equal(run(...args).status, status, args.join(" "));
  assert.deepEqual(await listed(), [
    { name: "octo/alpha", slots: 3, mergeWithoutAsking: false },
    { name: "octo/beta", slots: 5, mergeWithoutAsking: true },
  ]);
});

test("removing a repository hides its tasks, and adding it again brings them back", async (t) => {
  const { add, agent, list, operator, repository, today, update } =
    await started(t);
  const { id } = await repository();
  const task = await add({});
  for (const [body, status] of [
    [[], 400],
    [5, 400],
    [{}, 200],
  ] as const)
    assert.equal(
      (await operator.post(`${api}/repositories/${id}/remove`, body)).status,
      status,
    );
  assert.equal((await today()).repositories, undefined);
  for (const response of [
    await agent.get(`${api}/repository-tasks?repository=octo%2Falpha`),
    await agent.post(`${api}/repository-tasks/${task.id}/update`, {
      stage: "working",
    }),
    await agent.post(`${api}/repository-tasks`, {
      commandId: randomUUID(),
      repository: "octo/alpha",
      title: "Another",
    }),
  ])
    assert.equal(response.status, 404);
  assert.equal(
    (await repository("octo/alpha", { leadThread: "new-lead" })).id,
    id,
  );
  const restored = (await list()).repository;
  assert.equal(restored.leadThread, "new-lead");
  assert.deepEqual(
    restored.tasks.map((x) => x.id),
    [task.id],
  );
  await update(task.id, { stage: "working" });
});

test("a task keeps every change an agent makes, the last one winning, and a repeat records nothing", async (t) => {
  const { add, advance, list, operator, repository, update } = await started(t);
  await repository();
  const first = await add({ title: "Before", stage: "working" });
  const commandId = randomUUID();
  const body = {
    commandId,
    issue: 7,
    files: ["src/sign.ts"],
    waitsFor: [first.id],
  };
  const task = await add(body);
  assert.equal(task.stage, "queued");
  assert.deepEqual(task.waitsFor, [
    { id: first.id, title: "Before", stage: "working" },
  ]);
  assert.equal((await add(body, 200)).id, task.id);
  advance(minute);
  await update(task.id, {
    stage: "working",
    note: "Half way",
    caller: "worker-1",
  });
  await update(task.id, {
    stage: "working",
    note: "Half way",
    caller: "worker-1",
  });
  const latest = await update(task.id, { note: null, stage: "cancelled" });
  assert.equal(latest.note, null);
  assert.ok(latest.finishedAt !== null);
  // Reopened, it is no longer finished.
  assert.equal((await update(task.id, { stage: "stopped" })).finishedAt, null);
  const { repository: read } = await list();
  assert.deepEqual(
    read.tasks[1]!.history.map(({ by, thread, changes }) => ({
      by,
      thread,
      changes,
    })),
    [
      {
        by: "Lead bot",
        thread: null,
        changes: {
          title: "Fix the sign",
          stage: "queued",
          issue: 7,
          waitsFor: [first.id],
          files: ["src/sign.ts"],
        },
      },
      {
        by: "Lead bot",
        thread: "worker-1",
        changes: { stage: "working", note: "Half way", thread: "worker-1" },
      },
      {
        by: "Lead bot",
        thread: null,
        changes: { stage: "cancelled", note: null },
      },
      { by: "Lead bot", thread: null, changes: { stage: "stopped" } },
    ],
  );
  // The record is the agents': the operator's browser reads it.
  assert.equal(
    (
      await operator.post(`${api}/repository-tasks/${task.id}/update`, {
        stage: "done",
      })
    ).status,
    403,
  );
});

test("a task refuses a secret, and a wait for itself or for another repository's task", async (t) => {
  const { add, agent, f, repository } = await started(t);
  await repository();
  await repository("octo/beta");
  const task = await add({});
  const other = await add({ repository: "octo/beta" });
  const secret = "correct-horse-battery-staple";
  await f.secret(secret);
  for (const body of [
    { note: `The key is ${secret}` },
    { waitsFor: [task.id] },
    { waitsFor: [other.id] },
  ])
    assert.equal(
      (await agent.post(`${api}/repository-tasks/${task.id}/update`, body))
        .status,
      400,
    );
});

test("a thread id or repository name that later becomes a secret is left out of links and questions", async (t) => {
  const { add, agent, f, list, repository, today } = await started(t);
  await repository("octo/hush-hush-alpha", { leadThread: "hush-hush-lead" });
  const task = await add({
    repository: "octo/hush-hush-alpha",
    stage: "working",
    thread: "hush-hush-worker",
  });
  assert.ok(task.threadLinks);
  const asked = await agent.post(`${api}/decisions`, {
    commandId: randomUUID(),
    question: "Merge it?",
    repositoryTaskId: task.id,
  });
  assert.equal(asked.status, 201);
  await f.secret("hush-hush-worker", "hush-hush-lead", "hush-hush-alpha");
  const read = (await list("octo/hush-hush-alpha")).repository;
  assert.equal(read.lead.links, null);
  assert.equal(read.tasks[0]!.threadLinks, null);
  assert.ok(!JSON.stringify(read.tasks).includes("hush-hush-worker"));
  const [question] = (await today()).decisions;
  assert.equal(question!.question, "Merge it?");
  assert.equal(question!.repositoryTask, undefined);
});

test("a lead thread id that becomes a secret is withheld wherever repositories are listed", async (t) => {
  const { add, f, list, operator, repository, today } = await started(t);
  const { id } = await repository("octo/alpha", {
    leadThread: "hush-hush-lead",
  });
  await add({ stage: "working" });
  const listed = async () =>
    assistantRepositoryListResponseSchema.parse(
      await (await operator.get(`${api}/repositories`)).json(),
    );
  const responses = async () => [await list(), await today(), await listed()];
  const leads = async () => {
    const [tasks, now, all] = await Promise.all([list(), today(), listed()]);
    return [tasks.repository, now.repositories![0]!, all.repositories[0]!].map(
      (r) => r.leadThread,
    );
  };
  assert.deepEqual(await leads(), Array(3).fill("hush-hush-lead"));
  await f.secret("hush-hush-lead");
  for (const response of await responses())
    assert.ok(!JSON.stringify(response).includes("hush-hush-lead"));
  // What a task's thread shows in the same case.
  assert.deepEqual(await leads(), Array(3).fill("[redacted]"));
  assert.equal((await list()).repository.lead.links, null);
  const save = (leadThread: string) =>
    operator.post(`${api}/repositories/${id}`, {
      leadThread,
      slots: 3,
      mergeWithoutAsking: false,
    });
  const refused = await save("[redacted]");
  assert.equal(refused.status, 400);
  const { error } = (await refused.json()) as {
    error: { code: string; fields?: unknown };
  };
  assert.equal(error.code, "invalid-input");
  assert.match(JSON.stringify(error), /leadThread/);
  assert.equal((await save("new-lead")).status, 200);
  assert.deepEqual(await leads(), Array(3).fill("new-lead"));
});

test("the lead's own updates never make it a task's thread; the agent working the task's do", async (t) => {
  const { add, repository, update } = await started(t);
  await repository();
  const task = await add({ stage: "working", caller: lead });
  assert.equal(task.thread, null);
  assert.equal((await update(task.id, { caller: "worker" })).thread, "worker");
  assert.equal(
    (await update(task.id, { note: "Mine too", caller: "reviewer" })).thread,
    "worker",
  );
});

test("a question can name its task: an agent reads it and the answer back with the repository's tasks", async (t) => {
  const { add, agent, list, operator, repository, today } = await started(t);
  await repository();
  const task = await add({});
  const ask = (body: object) =>
    agent.post(`${api}/decisions`, {
      commandId: randomUUID(),
      question: "Merge the sign fix?",
      ...body,
    });
  const asked = await ask({ repositoryTaskId: task.id });
  assert.equal(asked.status, 201);
  const { decision } = assistantDecisionResponseSchema.parse(
    await asked.json(),
  );
  assert.deepEqual((await today()).decisions[0]!.repositoryTask, {
    id: task.id,
    repository: "octo/alpha",
  });
  await operator.post(`${api}/decisions/${decision.id}/answer`, {
    commandId: randomUUID(),
    expectedRevision: decision.revision,
    answers: { answer: { optionIds: [], text: "Yes, merge it" } },
  });
  assert.deepEqual(
    (await list()).questions.map((q) => [q.id, q.status, q.answers]),
    [
      [
        decision.id,
        "answered",
        { answer: { optionIds: [], text: "Yes, merge it" } },
      ],
    ],
  );
  assert.equal((await ask({ repositoryTaskId: randomUUID() })).status, 400);
});

for (const withRepositories of [false, true])
  test(`a question about no task arrives, alerts and gives its answer back ${withRepositories ? "beside" : "without"} repositories`, async (t) => {
    const push = recordingPush();
    const tools = await fakeRepositoryTools(t);
    const f = await createFixture(
      t,
      {
        agent: { runtime: "claude" },
        attention: { vapidSubject: "mailto:operator@example.com" },
        sources: tools.sources,
      },
      undefined,
      push.transport,
    );
    const operator = await sessionClient(await f.startWeb());
    assert.equal(
      (await operator.post(`${api}/push/subscriptions`, push.subscription()))
        .ok,
      true,
    );
    if (withRepositories)
      await operator.post(`${api}/repositories`, {
        name: "octo/alpha",
        leadThread: lead,
      });
    const { credential } = f.service.credentials.issue({
      name: "OpenBot",
      scope: "read-write",
    });
    const { decision } = (
      await f.service.assistant.askFromOutside(
        credential.id,
        {
          commandId: randomUUID(),
          question: "Which captain?",
          deadline: new Date(Date.now() + 5 * minute).toISOString(),
        },
        f.service.access(),
        () => {},
      )
    ).response;
    await f.service.attention.evaluate();
    assert.equal(push.sent.length, 1);
    const today = assistantTodayResponseSchema.parse(
      await (await operator.get(`${api}/today`)).json(),
    );
    assert.deepEqual(
      today.decisions.map((d) => [d.id, d.repositoryTask]),
      [[decision.id, undefined]],
    );
    assert.equal(today.repositories?.length, withRepositories ? 1 : undefined);
    await operator.post(`${api}/decisions/${decision.id}/answer`, {
      commandId: randomUUID(),
      expectedRevision: decision.revision,
      answers: { answer: { optionIds: [], text: "Saka" } },
    });
    const read = await f.service.assistant.outsideDecision(
      decision.id,
      credential.id,
      f.service.access(),
    );
    assert.deepEqual(read.decision.answers, {
      answer: { optionIds: [], text: "Saka" },
    });
  });

const factOf = (task: AssistantRepositoryTask | undefined) =>
  task?.prFact?.state;

test("a pull request is merged only when GitHub says so, and cab says when it couldn't check", async (t) => {
  const { add, advance, list, repository, tools, update } = await started(t);
  await repository();
  await tools.pullRequest("alpha", 12, "OPEN");
  const task = await add({ stage: "merging", pr: 12 });
  await update(task.id, { stage: "done", note: "Merged" });
  assert.equal(factOf((await list()).repository.tasks[0]), "open");
  await tools.lose("pr-alpha-12");
  advance(minute);
  assert.equal(factOf((await list()).repository.tasks[0]), "unavailable");
  await tools.pullRequest("alpha", 12, "MERGED");
  advance(minute);
  const [merged] = (await list()).repository.tasks;
  assert.deepEqual(merged!.prFact, {
    state: "merged",
    mergedAt: Date.parse("2026-12-01T10:00:00Z"),
  });
});

test("a lead reads quiet once it and its tasks' threads have been still for an hour, and never while cab can't tell", async (t) => {
  const s = await started(t);
  const { add, advance, list, repository, tools, update } = s;
  await repository();
  const status = async () => (await list()).repository.lead.status;
  const heard = s.now;
  await tools.thread(lead, "completed", heard);
  await tools.thread("worker", "completed", heard);
  // With nothing under way, a still lead is normal.
  const task = await add({});
  advance(120 * minute);
  assert.equal(await status(), "idle");

  await update(task.id, { stage: "working", thread: "worker" });
  assert.equal(await status(), "quiet");
  assert.equal((await list()).repository.lead.lastActiveAt, heard);
  // One active thread is enough: running, or active within the hour.
  await tools.thread("worker", "running", heard);
  advance(minute);
  assert.equal(await status(), "active");
  await tools.thread("worker", "completed", s.now);
  advance(59 * minute);
  assert.equal(await status(), "active");
  advance(minute);
  assert.equal(await status(), "quiet");
  // A thread T3 can't show may be active.
  await tools.lose("thread-worker");
  advance(minute);
  assert.equal(await status(), "unavailable");
});

test("Today lists every repository's tasks, finished ones for a week", async (t) => {
  const { add, advance, repository, today, update } = await started(t);
  await repository("octo/beta");
  await repository();
  const done = await add({});
  await add({ repository: "octo/beta", title: "Other" });
  await update(done.id, { stage: "done" });
  const listed = async () =>
    (await today()).repositories?.map(({ name, tasks }) => [
      name,
      tasks.length,
    ]);
  assert.deepEqual(await listed(), [
    ["octo/alpha", 1],
    ["octo/beta", 1],
  ]);
  advance(8 * 24 * 60 * minute);
  assert.deepEqual(await listed(), [
    ["octo/alpha", 0],
    ["octo/beta", 1],
  ]);
});

test("upgrading an older database keeps every row and adds no repositories", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, "assistant.sqlite");
  // The schema before repositories, holding an answered outside question.
  const level = migrations.findIndex((sql) =>
    sql.includes("CREATE TABLE repositories"),
  );
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, level)) old.exec(migration);
  old.exec(`
    INSERT INTO threads (id, title, createdAt) VALUES ('th', 'Kept', 1);
    INSERT INTO tasks (id, threadId, title, state, createdAt) VALUES ('ta', 'th', 'Kept', 'open', 1);
    INSERT INTO credentials (id, name, scope, verifier, createdAt, expiresAt) VALUES ('cr', 'Bot', 'read-write', 'h', 1, 2);
    INSERT INTO outside_tasks (taskId, credentialId, subject, notice, createdAt) VALUES ('ta', 'cr', 'Release', 0, 1);
    PRAGMA user_version = ${level};`);
  const tables = old
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name as string);
  const rows = (db: DatabaseSync) =>
    Object.fromEntries(
      tables.map((name) => [
        name,
        db
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .map((row) => ({ ...row })),
      ]),
    );
  const before = rows(old);
  old.close();

  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(
    db.prepare("PRAGMA user_version").get()!.user_version,
    schemaVersion,
  );
  const { outside_tasks: outside, ...kept } = rows(db);
  const { outside_tasks: outsideBefore, ...keptBefore } = before;
  assert.deepEqual(kept, keptBefore);
  assert.deepEqual(outside, [{ ...outsideBefore![0], repositoryTaskId: null }]);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM repositories").get()!.n,
    0,
  );
});

test("upgrading a database from before T3 project folders keeps each repository, without one", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, "assistant.sqlite");
  const level = migrations.findIndex((sql) => sql.includes("t3Project"));
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, level)) old.exec(migration);
  old.exec(`
    INSERT INTO repositories (id, name, leadThread, slots, mergeWithoutAsking, createdAt, updatedAt)
      VALUES ('re', 'octo/alpha', 'lead-thread', 2, 1, 1, 1);
    PRAGMA user_version = ${level};`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(
    db.prepare("PRAGMA user_version").get()!.user_version,
    schemaVersion,
  );
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM repositories").get() },
    {
      id: "re",
      name: "octo/alpha",
      leadThread: "lead-thread",
      slots: 2,
      mergeWithoutAsking: 1,
      removedAt: null,
      createdAt: 1,
      updatedAt: 1,
      t3Project: null,
      displayName: null,
    },
  );
});

test("a repository takes a display name the operator can change and clear, shown safely, and refuses one too long, on two lines or holding a secret", async (t) => {
  const { f, list, operator, repository, today } = await started(t);
  const added = await repository("octo/alpha", {
    displayName: " Garden app ",
  });
  assert.equal(added.displayName, "Garden app");
  // The CLI names none.
  assert.equal((await repository("octo/beta")).displayName, null);
  const listed = async () =>
    assistantRepositoryListResponseSchema
      .parse(await (await operator.get(`${api}/repositories`)).json())
      .repositories.map((r) => [r.name, r.displayName]);
  const onToday = async () =>
    (await today()).repositories!.map((r) => r.displayName);
  assert.deepEqual(await listed(), [
    ["octo/alpha", "Garden app"],
    ["octo/beta", null],
  ]);
  assert.deepEqual(await onToday(), ["Garden app", null]);
  const save = (displayName?: string | null) =>
    operator.post(`${api}/repositories/${added.id}`, {
      leadThread: lead,
      slots: 3,
      mergeWithoutAsking: false,
      displayName,
    });
  const saved = async (displayName?: string | null) => {
    assert.equal((await save(displayName)).status, 200);
    return (await list()).repository.displayName;
  };
  assert.equal(await saved("x".repeat(60)), "x".repeat(60));
  // Blank, null or left out, the name is cleared.
  for (const cleared of ["", "  ", null, undefined]) {
    assert.equal(await saved("Allotment"), "Allotment");
    assert.equal(await saved(cleared), null);
  }
  await f.secret("hush-name");
  for (const bad of ["x".repeat(61), "Garden\napp", "My hush-name"]) {
    const refused = await save(bad);
    assert.equal(refused.status, 400);
    assert.equal(
      ((await refused.json()) as { error: { code: string } }).error.code,
      "invalid-input",
    );
  }
  assert.equal(await saved("Garden app"), "Garden app");
  // One saved before it became a secret is redacted.
  await f.secret("Garden");
  assert.deepEqual(await onToday(), ["[redacted] app", null]);
});

test("upgrading a database from before display names keeps each repository, without one", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const file = join(dataDir, "assistant.sqlite");
  const level = migrations.findIndex((sql) => sql.includes("displayName"));
  const old = new DatabaseSync(file);
  for (const migration of migrations.slice(0, level)) old.exec(migration);
  old.exec(`
    INSERT INTO repositories (id, name, leadThread, slots, mergeWithoutAsking, t3Project, createdAt, updatedAt)
      VALUES ('re', 'octo/alpha', 'lead-thread', 2, 1, '/work/garden', 1, 1);
    PRAGMA user_version = ${level};`);
  old.close();
  const db = openDatabase(file);
  t.after(() => db.close());
  assert.equal(
    db.prepare("PRAGMA user_version").get()!.user_version,
    schemaVersion,
  );
  assert.deepEqual(
    {
      ...db
        .prepare("SELECT name, t3Project, displayName FROM repositories")
        .get(),
    },
    { name: "octo/alpha", t3Project: "/work/garden", displayName: null },
  );
});

test("a repository keeps the T3 project folder the operator gave, shown safely, and refuses one that isn't a path or holds a secret", async (t) => {
  const { f, list, operator, repository, today } = await started(t);
  const added = await repository("octo/alpha", {
    t3Project: "/work/garden",
  });
  assert.equal(added.t3Project, "/work/garden");
  // The CLI and an older form name none.
  assert.equal((await repository("octo/beta")).t3Project, null);
  const listed = async () =>
    assistantRepositoryListResponseSchema
      .parse(await (await operator.get(`${api}/repositories`)).json())
      .repositories.map((r) => r.t3Project);
  assert.deepEqual(await listed(), ["/work/garden", null]);
  const save = (t3Project: unknown) =>
    operator.post(`${api}/repositories/${added.id}`, {
      leadThread: lead,
      slots: 3,
      mergeWithoutAsking: false,
      t3Project,
    });
  for (const bad of [
    "work/garden",
    "/work/\u0000garden",
    `/${"a".repeat(1024)}`,
  ])
    assert.equal((await save(bad)).status, 400);
  await f.secret("hush-folder");
  const refused = await save("/work/hush-folder");
  assert.equal(refused.status, 400);
  assert.equal(
    ((await refused.json()) as { error: { code: string } }).error.code,
    "invalid-input",
  );
  // One saved before it became a secret is redacted wherever repositories are read, an agent's read
  // and Today included, and withheld while the secrets can't be read.
  const read = async () => [
    ...(await listed()),
    (await list()).repository.t3Project,
    (await today()).repositories![0]!.t3Project,
  ];
  await f.secret("garden");
  assert.deepEqual(await read(), [
    "/work/[redacted]",
    null,
    "/work/[redacted]",
    "/work/[redacted]",
  ]);
  await f.secret("x".repeat(64 * 1024 + 1));
  const withheld = "(withheld: it can't be shown safely)";
  assert.deepEqual(await read(), [withheld, null, withheld, withheld]);
  await f.secret("garden");
  assert.equal((await save(null)).status, 200);
  assert.deepEqual(await listed(), [null, null]);
});

test("the operator's browser lists the open threads of a folder's T3 project safely; an agent may not, and T3 says why when it can't", async (t) => {
  const { advance, agent, f, operator, tools } = await started(t);
  const folder = "/work/garden";
  const at = (minutes: number) =>
    new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString();
  const thread = (
    threadId: string,
    title: string,
    minutes: number,
    more = {},
  ) => ({
    threadId,
    title,
    projectId: "proj-a",
    updatedAt: at(minutes),
    settled: false,
    parentThreadId: null,
    status: "idle",
    ...more,
  });
  await tools.threadList(folder, [
    thread("garden", "Garden planner lead", 1),
    thread("done", "Settled one", 9, { settled: true }),
    thread("child", "A subagent", 8, { parentThreadId: "garden" }),
    thread("leaky", "Deploy with token=abc123 now", 5),
    thread("spoofed", `\u202Eevil\u202C\nsecond   line\t${"x".repeat(200)}`, 3),
    thread("vault-7731-thread", "Holds a secret id", 7),
    thread("bad id", "Not an id cab takes", 6),
    thread("weather", "Weather widget about vault-7731", 4),
    // A thread listed twice is offered once, as its newest copy.
    thread("garden", "Garden planner lead (older)", 0),
  ]);
  await f.secret("vault-7731");
  const get = (query: string) =>
    operator.get(`${api}/repositories/t3-threads${query}`);
  const read = async (project = folder) => {
    // Past the time a list read is shared, so each one reads T3 again.
    advance(minute);
    const response = await get(`?project=${encodeURIComponent(project)}`);
    assert.equal(response.status, 200);
    return assistantT3ThreadListResponseSchema.parse(await response.json());
  };
  const listed = await read();
  assert.ok(listed.available);
  // Newest first and each once; settled, subagent, secret-id and invalid-id threads left out.
  assert.deepEqual(
    listed.threads.map((t) => t.threadId),
    ["leaky", "weather", "spoofed", "garden"],
  );
  const titles = Object.fromEntries(
    listed.threads.map((t) => [t.threadId, t.title]),
  );
  assert.equal(titles.leaky, "Deploy with token=[redacted] now");
  assert.equal(titles.weather, "Weather widget about [redacted]");
  assert.equal(titles.garden, "Garden planner lead");
  assert.ok(titles.spoofed!.startsWith("evil second line x"));
  assert.equal([...titles.spoofed!].length, 120);
  assert.ok(titles.spoofed!.endsWith("…"));
  assert.ok(!JSON.stringify(listed).includes("vault-7731"));
  // At most 200, the newest.
  await tools.threadList(
    "/work/busy",
    Array.from({ length: 205 }, (_, i) => thread(`busy-${i}`, `Busy ${i}`, i)),
  );
  const busy = await read("/work/busy");
  assert.equal(busy.threads.length, 200);
  assert.equal(busy.threads[0]!.threadId, "busy-204");

  // A credential, even an agent's that may read repositories, may not list them.
  assert.equal(
    (
      await agent.get(
        `${api}/repositories/t3-threads?project=${encodeURIComponent(folder)}`,
      )
    ).status,
    403,
  );
  // Exactly one folder, as an absolute path without control characters.
  for (const query of [
    "",
    "?project=",
    "?project=work%2Fgarden",
    "?project=%2Fwork%2F%01garden",
    `?project=%2F${"a".repeat(1024)}`,
    "?project=%2Fwork&project=%2Fother",
    "?project=%2Fwork&view=x",
  ])
    assert.equal((await get(query)).status, 400, query);

  // A folder no T3 project holds says so; any other failure says only that T3 couldn't be read.
  const noProject = {
    apiVersion: 1,
    available: false,
    reason: "no-project",
    threads: [],
  };
  const unavailable = { ...noProject, reason: "unavailable" };
  assert.deepEqual(await read("/elsewhere"), noProject);
  await tools.threadList(folder, "not json");
  assert.deepEqual(await read(), unavailable);
  await tools.threadList(folder, [{ threadId: "weather" }]);
  assert.deepEqual(await read(), unavailable);
  await tools.threadList(folder, []);
  assert.deepEqual(await read(), {
    apiVersion: 1,
    available: true,
    threads: [],
  });
  await f.secret("x".repeat(64 * 1024 + 1));
  assert.deepEqual(await read(), unavailable);
  await f.secret("vault-7731");
  await tools.loseEnvironment();
  assert.deepEqual(await read(), unavailable);
});

test("a lead thread's title is redacted before it is cleaned, so a secret holding spaces, a line break or a bidi character never shows", async (t) => {
  const { f, operator, tools } = await started(t);
  const thread = (threadId: string, title: string, minutes: number) => ({
    threadId,
    title,
    projectId: "proj",
    updatedAt: new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString(),
    settled: false,
    parentThreadId: null,
  });
  await tools.threadList("/work/garden", [
    thread("spaced", "Deploy pass  phrase now", 4),
    thread("tabbed", "Deploy a\tb now", 3),
    thread("lines", "Deploy line1\nline2 now", 2),
    // Whole only once the bidi character is stripped.
    thread("split", "Deploy hush\u200Fkey now", 1),
  ]);
  await f.secret("pass  phrase", "a\tb", "line1\nline2", "hushkey");
  const response = await operator.get(
    `${api}/repositories/t3-threads?project=%2Fwork%2Fgarden`,
  );
  const { threads } = assistantT3ThreadListResponseSchema.parse(
    await response.json(),
  );
  assert.deepEqual(
    threads.map((t) => t.title),
    Array(4).fill("Deploy [redacted] now"),
  );
});
