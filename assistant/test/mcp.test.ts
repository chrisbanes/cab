import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  type AssistantDecision,
  assistantTodayResponseSchema,
} from "../server/contracts.js";
import type { Config } from "../server/service.js";
import {
  cleanup,
  createFixture,
  fakeRepositoryTools,
  sessionClient,
  until,
} from "./fixtures.js";

const cli = fileURLToPath(new URL("../server/cli.js", import.meta.url));
const api = "/api/assistant/v1";

/** The parent's environment without an address or credential of its own. */
function cleanEnv() {
  const {
    CAB_ASSISTANT_TOKEN: _t,
    CAB_ASSISTANT_URL: _u,
    T3CODE_THREAD_ID: _thread,
    ...rest
  } = process.env;
  return rest as Record<string, string>;
}

async function started(t: TestContext, config?: Config) {
  const fixture = await createFixture(t, config);
  const web = await fixture.startWeb();
  const issued = fixture.service.credentials.issue({
    name: "Build bot",
    scope: "read-write",
    apps: ["github"],
  });
  /**
   * Connects an MCP client to `cab-assistant mcp` run with `token`. Every tool result and
   * everything the server writes to stderr is checked for the credential.
   */
  const connect = async (
    token = issued.token,
    url = web.origin,
    env: Record<string, string> = {},
  ) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp", "--url", url],
      env: { ...cleanEnv(), ...env, CAB_ASSISTANT_TOKEN: token },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    const client = new Client({ name: "mcp-test", version: "1" });
    await client.connect(transport);
    cleanup(t, async () => {
      await client.close();
      assert.ok(!stderr.includes(token), "the credential is in stderr");
    });
    const call = async (
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        signal ? { signal } : {},
      );
      assert.ok(
        !JSON.stringify(result).includes(token),
        "the credential is in a tool result",
      );
      const content = result.content as { type: string; text: string }[];
      return { isError: result.isError === true, text: content[0]!.text };
    };
    return { client, call, stderr: () => stderr };
  };
  return { fixture, web, issued, connect };
}

/** A single-decision tool result, checked to leave out cab's internal task ID. */
const resultOf = (text: string) => {
  const result = JSON.parse(text.split("\n")[0]!) as {
    apiVersion: number;
    decision: Omit<AssistantDecision, "taskId"> | null;
    timedOut?: boolean;
  };
  assert.equal("taskId" in (result.decision ?? {}), false);
  return result;
};

test("mcp lists its tools", async (t) => {
  const { connect } = await started(t);
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "cab_add_task",
    "cab_ask",
    "cab_list_open",
    "cab_list_tasks",
    "cab_may_i",
    "cab_next_check_in",
    "cab_notify",
    "cab_update",
    "cab_update_task",
    "cab_wait",
    "cab_withdraw",
  ]);
  assert.equal(client.getServerVersion()?.name, "cab-assistant");
});

test("mcp serves the cab skill as its instructions: a one-line trigger first, under the client limits", async (t) => {
  const { connect } = await started(t);
  const { client } = await connect();
  const instructions = client.getInstructions() ?? "";
  const [first = "", blank, ...rest] = instructions.split("\n");
  assert.ok(first.length > 0 && first.length <= 250, "line 1 fits Codex's 250");
  assert.ok(
    instructions.length < 4096,
    "the whole text fits Claude Code's 4096",
  );
  assert.equal(blank, "");
  const skill = await readFile(
    new URL("../../../assistant/skills/cab/SKILL.md", import.meta.url),
    "utf8",
  );
  assert.ok(skill.includes(`description: ${first}\n`));
  assert.equal(
    rest.join("\n"),
    skill.slice(skill.indexOf("\n---\n", 4) + 5).trim(),
  );
});

test("the task tools keep a task from its T3 thread and give everything about it back", async (t) => {
  const tools = await fakeRepositoryTools(t);
  await tools.thread("worker-1", "running", Date.now());
  const { fixture, web, issued, connect } = await started(t, {
    agent: { runtime: "claude" },
    sources: tools.sources,
  });
  const settings = { leadThread: "lead-1", slots: 2, mergeWithoutAsking: true };
  fixture.service.repositories.add(
    { name: "octo/alpha", ...settings },
    () => {},
  );
  const lead = await connect(issued.token, web.origin, {
    T3CODE_THREAD_ID: "lead-1",
  });
  const added = await lead.call("cab_add_task", {
    repository: "octo/alpha",
    title: "Fix the sign",
    issue: 7,
  });
  const { task } = JSON.parse(added.text) as { task: { id: string } };
  const worker = await connect(issued.token, web.origin, {
    T3CODE_THREAD_ID: "worker-1",
  });
  const updated = await worker.call("cab_update_task", {
    id: task.id,
    stage: "working",
    note: "Reading the code",
  });
  assert.equal(updated.isError, false, updated.text);
  const asked = await worker.call("cab_ask", {
    question: "Use the new font?",
    task: task.id,
  });
  assert.equal(asked.isError, false, asked.text);

  const listed = await lead.call("cab_list_tasks", {
    repository: "octo/alpha",
  });
  const read = JSON.parse(listed.text);
  assert.equal(read.yourThread, "lead-1");
  assert.equal(read.repository.leadThread, settings.leadThread);
  assert.equal(read.repository.slots, settings.slots);
  assert.equal(read.repository.mergeWithoutAsking, settings.mergeWithoutAsking);
  assert.equal(read.repository.lead.status, "active");
  const [shown] = read.repository.tasks;
  assert.equal(shown.issue, 7);
  assert.equal(shown.stage, "working");
  assert.equal(shown.thread, "worker-1");
  assert.equal(shown.threadFact.state, "running");
  assert.deepEqual(
    shown.history.map((e: { thread: string }) => e.thread),
    ["lead-1", "worker-1"],
  );
  assert.deepEqual(
    read.questions.map((q: AssistantDecision) => [q.question, q.status]),
    [["Use the new font?", "open"]],
  );
  const may = await worker.call("cab_may_i", {
    id: task.id,
    action: "merge",
  });
  assert.equal(may.isError, false, may.text);
  assert.equal(JSON.parse(may.text).allowed, settings.mergeWithoutAsking);
  // The only task ID an agent sees is the repository task's.
  const [question] = read.questions;
  assert.equal("taskId" in question, false);
  const byQuestion = await lead.call("cab_update_task", {
    id: question.repositoryTask.id,
    note: "Asked about the font",
  });
  assert.equal(byQuestion.isError, false, byQuestion.text);

  // Without T3 Code's variable the agent names its thread; where it is set, it wins.
  const elsewhere = await connect();
  const yourThread = async (from: typeof lead, said?: string) =>
    JSON.parse(
      (
        await from.call("cab_list_tasks", {
          repository: "octo/alpha",
          ...(said ? { yourThread: said } : {}),
        })
      ).text,
    ).yourThread;
  assert.equal(await yourThread(elsewhere), null);
  assert.equal(await yourThread(elsewhere, "worker-2"), "worker-2");
  assert.equal(await yourThread(worker, "lead-1"), "worker-1");
  const own = await elsewhere.call("cab_add_task", {
    repository: "octo/alpha",
    title: "Paint the door",
    stage: "working",
    yourThread: "worker-2",
  });
  assert.equal(JSON.parse(own.text).task.thread, "worker-2");
  const noted = await elsewhere.call("cab_update_task", {
    id: task.id,
    note: "Reviewed",
    yourThread: "worker-2",
  });
  assert.equal(JSON.parse(noted.text).task.history.at(-1).thread, "worker-2");

  const absent = await lead.call("cab_list_tasks", { repository: "octo/no" });
  assert.equal(absent.isError, true);
  assert.match(
    absent.text,
    /not in cab\. The operator adds it in Settings › Repositories or with `cab-assistant repository add` on the cab machine\./,
  );
});

test("cab_ask asks at once and cab_wait returns the operator's answer", async (t) => {
  const { web, connect } = await started(t);
  const { call } = await connect();
  const deadline = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
  const asked = await call("cab_ask", {
    question: "Ship the release tonight?",
    context: "All checks passed.",
    options: [
      { label: "Ship", effect: "Publishes 4.2 to every user tonight" },
      { label: "Hold", effect: "Keeps 4.1 until Monday" },
    ],
    recommended: "Ship",
    deadline,
    preparationMinutes: 30,
    subject: "Release 4.2",
  });
  assert.equal(asked.isError, false, asked.text);
  const { apiVersion, decision } = resultOf(asked.text);
  assert.equal(apiVersion, 1);
  assert.ok(decision);
  assert.equal(decision.status, "open");
  assert.equal(decision.deadline, Date.parse(deadline));
  assert.equal(decision.preparationMinutes, 30);
  assert.deepEqual(decision.form, {
    version: 1,
    questions: [
      {
        id: "answer",
        kind: "single-choice",
        label: "Ship the release tonight?",
        description: "All checks passed.",
        required: true,
        customAllowed: false,
        options: [
          {
            id: "Ship",
            label: "Ship",
            description: "Publishes 4.2 to every user tonight",
          },
          { id: "Hold", label: "Hold", description: "Keeps 4.1 until Monday" },
        ],
        recommended: ["Ship"],
      },
    ],
  });

  const operator = await sessionClient(web);
  const today = assistantTodayResponseSchema.parse(
    await (await operator.get(`${api}/today`)).json(),
  );
  const shown = today.decisions.find((d) => d.id === decision.id);
  assert.equal(shown?.outside?.name, "Build bot");

  const waiting = call("cab_wait", { id: decision.id, timeoutSeconds: 30 });
  const answer = await operator.post(`${api}/decisions/${decision.id}/answer`, {
    commandId: randomUUID(),
    expectedRevision: decision.revision,
    answers: { answer: { optionIds: ["Ship"], text: "" } },
  });
  assert.equal(answer.status, 200);
  const waited = await waiting;
  assert.equal(waited.isError, false, waited.text);
  const done = resultOf(waited.text);
  assert.equal(done.timedOut, false);
  assert.equal(done.decision?.status, "answered");
  assert.deepEqual(done.decision?.answers, {
    answer: { optionIds: ["Ship"], text: "" },
  });

  // The same subject groups the next decision in the same thread.
  const next = await call("cab_ask", {
    question: "Tag the release?",
    subject: "Release 4.2",
  });
  assert.equal(resultOf(next.text).decision?.threadId, decision.threadId);
});

test("cab_ask shows the evidence it is given, and refuses an invalid item without asking", async (t) => {
  const { web, connect } = await started(t);
  const { call } = await connect();
  const evidence = [
    { kind: "fact", label: "Checks", value: "All green", status: "ok" },
    { kind: "source", label: "Run", url: "https://example.com/run/1" },
  ];
  const asked = await call("cab_ask", { question: "Ship it?", evidence });
  assert.equal(asked.isError, false, asked.text);
  assert.deepEqual(resultOf(asked.text).decision?.evidence, evidence);

  const bad = await call("cab_ask", {
    question: "Ship it too?",
    evidence: [{ kind: "source", label: "Run", url: "file:///etc/passwd" }],
  });
  assert.equal(bad.isError, true);
  const today = assistantTodayResponseSchema.parse(
    await (await (await sessionClient(web)).get(`${api}/today`)).json(),
  );
  assert.deepEqual(
    today.decisions.map((d) => d.question),
    ["Ship it?"],
  );
});

test("cab_ask and cab_update say what the question blocks, and a bad item is refused by name", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const blocks = { stopped: "No signing key.", holdsUp: ["The 4.3 release"] };
  const asked = resultOf(
    (await call("cab_ask", { question: "Ship it?", ...blocks })).text,
  ).decision!;
  assert.deepEqual({ stopped: asked.stopped, holdsUp: asked.holdsUp }, blocks);
  const updated = resultOf(
    (
      await call("cab_update", {
        decisionId: asked.id,
        question: "Ship it?",
        holdsUp: ["Docs"],
      })
    ).text,
  ).decision!;
  assert.equal(updated.stopped, undefined);
  assert.deepEqual(updated.holdsUp, ["Docs"]);
  const refused = await call("cab_ask", {
    question: "Ship it?",
    holdsUp: [" "],
  });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /\(holdsUp\)/);
});

test("cab_ask passes its source through to the decision", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const asked = await call("cab_ask", {
    question: "Approve the PR?",
    source: { app: "github", url: "https://github.com/o/r/pull/1" },
  });
  assert.equal(asked.isError, false, asked.text);
  assert.deepEqual(resultOf(asked.text).decision?.source, {
    app: "github",
    links: { app: null, web: "https://github.com/o/r/pull/1" },
  });
});

test("cab_ask forwards its source as given, so a secret its canonical form would hide is refused and nothing is stored", async (t) => {
  const { fixture, connect } = await started(t);
  await fixture.secret("Private-Host");
  const { call } = await connect();
  const refused = await call("cab_ask", {
    question: "Approve the PR?",
    source: { app: "github", url: "https://Private-Host.example.com/pull/1" },
  });
  assert.equal(refused.isError, true, refused.text);
  assert.equal(
    fixture.db.prepare("SELECT COUNT(*) AS n FROM questions").get()!.n,
    0,
  );
});

test("cab_next_check_in returns only the time, null without check-in windows", async (t) => {
  const none = await started(t);
  const { call } = await none.connect();
  await call("cab_ask", { question: "Order more stock?" });
  const unset = await call("cab_next_check_in", {});
  assert.equal(unset.isError, false, unset.text);
  assert.deepEqual(JSON.parse(unset.text), {
    apiVersion: 1,
    nextCheckInAt: null,
  });

  const windows = await started(t, {
    agent: { runtime: "claude" },
    attention: {
      checkIns: { timeZone: "Europe/London", weekdays: ["08:30", "17:30"] },
    },
  });
  const { call: configured } = await windows.connect();
  await configured("cab_ask", { question: "Order more stock?" });
  const set = JSON.parse((await configured("cab_next_check_in", {})).text);
  assert.deepEqual(Object.keys(set).sort(), ["apiVersion", "nextCheckInAt"]);
  assert.ok(set.nextCheckInAt > Date.now());
});

test("cab_wait returns the open decision when its timeout passes", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const asked = resultOf(
    (await call("cab_ask", { question: "Order more stock?" })).text,
  );
  const waited = await call("cab_wait", {
    id: asked.decision!.id,
    timeoutSeconds: 1,
  });
  assert.equal(waited.isError, false, waited.text);
  const result = resultOf(waited.text);
  assert.equal(result.timedOut, true);
  assert.equal(result.decision?.status, "open");
  assert.match(waited.text, /call cab_wait again/);
});

test("mcp refuses a revoked credential and exits 2 without one", async (t) => {
  const { fixture, web, connect } = await started(t);
  const revoked = fixture.service.credentials.issue({
    name: "Old bot",
    scope: "read-write",
  });
  fixture.service.credentials.revoke(revoked.credential.id);
  const { call } = await connect(revoked.token);
  const refused = await call("cab_ask", { question: "Ship it?" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /credential-invalid/);
  const bad = await call("cab_ask", {
    question: "Ship it?",
    recommended: "Ship",
  });
  assert.equal(bad.isError, true);

  const child = spawn(process.execPath, [cli, "mcp", "--url", web.origin], {
    env: cleanEnv(),
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = (await once(child, "close")) as [number];
  assert.equal(code, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /CAB_ASSISTANT_TOKEN/);
});

test("a cancelled cab_wait stops reading the decision", async (t) => {
  const { connect } = await started(t);
  const asked = await (await connect()).call("cab_ask", {
    question: "Renew the certificate?",
  });
  const open = resultOf(asked.text).decision!;
  // An assistant stand-in that counts reads and always answers with the open decision.
  let reads = 0;
  const stub = createServer((_request, response) => {
    reads++;
    response.writeHead(200, { "content-type": "application/json" });
    // The API's decision has the `taskId` the tool result left out.
    const decision = { ...open, taskId: randomUUID() };
    response.end(JSON.stringify({ apiVersion: 1, decision }));
  });
  stub.listen(0, "127.0.0.1");
  await once(stub, "listening");
  cleanup(t, () => {
    stub.closeAllConnections();
    stub.close();
  });
  const { port } = stub.address() as AddressInfo;
  const { call } = await connect(undefined, `http://127.0.0.1:${port}`);

  const cancel = new AbortController();
  const waiting = call(
    "cab_wait",
    { id: open.id, timeoutSeconds: 3600 },
    cancel.signal,
  ).catch((error: unknown) => error);
  await until(() => reads === 1);
  cancel.abort();
  assert.ok((await waiting) instanceof Error);
  // Longer than the 2-second poll interval: a wait still running would read again.
  await delay(3000);
  assert.equal(reads, 1);
});

test("cab_ask takes an expiry and cab_withdraw takes the decision back, which cab_wait then returns", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const asked = await call("cab_ask", {
    question: "Hold the meeting room?",
    expiresAt,
  });
  assert.equal(asked.isError, false, asked.text);
  const decision = resultOf(asked.text).decision!;
  assert.equal(decision.expiresAt, Date.parse(expiresAt));

  const withdrawn = await call("cab_withdraw", {
    decisionId: decision.id,
    reason: "The meeting moved online.",
  });
  assert.equal(withdrawn.isError, false, withdrawn.text);
  const shown = resultOf(withdrawn.text);
  assert.equal(shown.apiVersion, 1);
  assert.deepEqual(
    [shown.decision?.status, shown.decision?.withdrawReason],
    ["withdrawn", "The meeting moved online."],
  );
  const waited = resultOf(
    (await call("cab_wait", { id: decision.id, timeoutSeconds: 5 })).text,
  );
  assert.deepEqual(
    [waited.decision?.status, waited.timedOut],
    ["withdrawn", false],
  );
  const unknown = await call("cab_withdraw", { decisionId: randomUUID() });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /not-found/);
});

test("cab_update replaces an open decision in place, and is refused once it is settled", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const decision = resultOf(
    (await call("cab_ask", { question: "Ship 4.2?" })).text,
  ).decision!;
  const updated = await call("cab_update", {
    decisionId: decision.id,
    question: "Ship 4.3?",
    options: [
      { label: "Ship", effect: "Releases 4.3 now" },
      { label: "Hold", effect: "Keeps 4.1 live" },
    ],
    evidence: [{ kind: "fact", label: "Tests", value: "412 passed" }],
  });
  assert.equal(updated.isError, false, updated.text);
  const listed = JSON.parse((await call("cab_list_open", {})).text) as {
    decisions: AssistantDecision[];
  };
  assert.deepEqual(listed.decisions, [resultOf(updated.text).decision]);
  assert.equal("taskId" in listed.decisions[0]!, false);
  assert.deepEqual(
    [listed.decisions[0]?.id, listed.decisions[0]?.question],
    [decision.id, "Ship 4.3?"],
  );
  await call("cab_withdraw", { decisionId: decision.id });
  const settled = await call("cab_update", {
    decisionId: decision.id,
    question: "Ship 4.4?",
  });
  assert.equal(settled.isError, true);
  assert.match(settled.text, /was withdrawn.*Ask a new decision instead/);
});

test("cab_list_open lists this credential's open decisions, or all of them with includeSettled", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const ask = async (args: Record<string, unknown>) =>
    resultOf((await call("cab_ask", args)).text).decision!;
  const release = await ask({ question: "Ship 4.2?", subject: "Release 4.2" });
  const venue = await ask({ question: "Book the venue?" });
  assert.equal(
    (await call("cab_withdraw", { decisionId: venue.id })).isError,
    false,
  );
  const list = async (args: Record<string, unknown>) => {
    const result = await call("cab_list_open", args);
    assert.equal(result.isError, false, result.text);
    const parsed = JSON.parse(result.text) as {
      apiVersion: number;
      decisions: AssistantDecision[];
      hasMore: boolean;
    };
    return [
      parsed.apiVersion,
      parsed.decisions.map((d) => [d.id, d.status]),
      parsed.hasMore,
    ];
  };
  assert.deepEqual(await list({}), [1, [[release.id, "open"]], false]);
  assert.deepEqual(await list({ includeSettled: true, limit: 1 }), [
    1,
    [[venue.id, "withdrawn"]],
    true,
  ]);
  assert.deepEqual(
    await list({ subject: "Release 4.2", threadId: release.threadId }),
    [1, [[release.id, "open"]], false],
  );
  const refused = await call("cab_list_open", { threadId: "not-a-uuid" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /invalid-input/);
});

test("cab_notify posts a Notice, updates it in place by its id, and refuses a question's fields", async (t) => {
  const { connect } = await started(t);
  const { call } = await connect();
  const listed = async () =>
    (
      JSON.parse((await call("cab_list_open", {})).text) as {
        decisions: AssistantDecision[];
      }
    ).decisions;
  const posted = await call("cab_notify", {
    notice: "Backup running",
    context: "Half way.",
    subject: "Backups",
    source: { app: "github", url: "https://github.com/o/r/actions" },
  });
  assert.equal(posted.isError, false, posted.text);
  const notice = resultOf(posted.text).decision!;
  assert.deepEqual(
    [notice.kind, notice.question, notice.context, notice.source?.app],
    ["notice", "Backup running", "Half way.", "github"],
  );
  assert.deepEqual(await listed(), [notice]);

  const updated = await call("cab_notify", {
    decisionId: notice.id,
    notice: "Backup finished",
    evidence: [{ kind: "fact", label: "Size", value: "412 GB" }],
  });
  assert.equal(updated.isError, false, updated.text);
  assert.deepEqual(
    (await listed()).map((d) => [d.id, d.question, d.evidence.length]),
    [[notice.id, "Backup finished", 1]],
  );

  for (const [args, why] of [
    [{ notice: "Done", question: "Done?" }, /question/],
    [{ notice: "Done", options: [{ label: "A", effect: "B" }] }, /options/],
    [{ notice: "Done", deadline: "2030-01-01T00:00:00Z" }, /deadline/],
    [{ notice: "Done", preparationMinutes: 5 }, /preparationMinutes/],
    [{ notice: "Done", stopped: "No key" }, /stopped/],
    [{ notice: "Done", holdsUp: ["Docs"] }, /holdsUp/],
    [{ notice: "Done", expiresAt: "2099-01-01T00:00:00Z" }, /7 days/],
    [{ notice: "Done", decisionId: notice.id, subject: "Other" }, /subject/],
  ] as const) {
    const refused = await call("cab_notify", args);
    assert.equal(refused.isError, true, JSON.stringify(args));
    assert.match(refused.text, why);
  }
  const asked = await call("cab_update", {
    decisionId: notice.id,
    question: "Keep it?",
  });
  assert.equal(asked.isError, true);
  assert.match(asked.text, /This is a Notice.*cab_notify/);
  assert.equal((await listed()).length, 1);

  const withdrawn = await call("cab_withdraw", { decisionId: notice.id });
  assert.equal(resultOf(withdrawn.text).decision?.status, "withdrawn");
  assert.deepEqual(await listed(), []);
});

test("an unknown outcome names the commandId to retry with, where the tool takes one", async (t) => {
  const { issued, connect } = await started(t);
  const { call } = await connect(issued.token, "http://127.0.0.1:1");
  const commandId = randomUUID();
  const withdrawn = await call("cab_withdraw", {
    decisionId: randomUUID(),
    commandId,
  });
  assert.ok(withdrawn.text.endsWith(`; retry with commandId ${commandId}`));
  const read = await call("cab_next_check_in", {});
  assert.equal(read.isError, true);
  assert.doesNotMatch(read.text, /retry with/);
});
