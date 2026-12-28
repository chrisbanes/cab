import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { ClaudeRuntime, turnEnvironment } from "../server/claude.js";
import { CodexRuntime } from "../server/codex.js";
import type { TurnInput } from "../server/runtime.js";
import { AssistantService } from "../server/service.js";
import { cleanup, fakeCodex, recordingHooks, until } from "./fixtures.js";

const seat = [
  {
    id: "seat",
    header: "Seat",
    question: "Window or aisle?",
    isOther: false,
    isSecret: false as const,
    options: [{ label: "Window", description: "Sit by the window" }],
  },
];

async function codex(
  t: TestContext,
  script: string,
  options?: ConstructorParameters<typeof CodexRuntime>[1],
) {
  const fake = await fakeCodex(t, script);
  const runtime = new CodexRuntime(fake.executable, options);
  cleanup(t, () => runtime.stop());
  const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  const input: TurnInput = {
    sessionId: null,
    workspace,
    prompt: () => ({ text: "Plan the trip" }),
    agent: { runtime: "codex" },
    env: {},
  };
  return { fake, runtime, input };
}

test("the fake Codex's received messages leave out a line still being appended until it is complete", async (t) => {
  const fake = await fakeCodex(t, "");
  const log = join(dirname(fake.executable), "received.jsonl");
  await writeFile(log, '{"method":"first"}\n{"method":"sec');
  assert.deepEqual(fake.received(), [{ method: "first" }]);
  await writeFile(log, '{"method":"first"}\n{"method":"second"}');
  assert.deepEqual(fake.received(), [{ method: "first" }]);
  await writeFile(log, '{"method":"first"}\n{"method":"second"}\n');
  assert.deepEqual(fake.received(), [
    { method: "first" },
    { method: "second" },
  ]);
});

test("a Claude turn's secrets never override its control variables or restore a removed credential", () => {
  const env = turnEnvironment(
    "/tmp/ens-base",
    {
      TRIP_TOKEN: "kept",
      ANTHROPIC_API_KEY: "billing",
      CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "0",
      CLAUDE_CODE_TMPDIR: "/elsewhere",
    },
    { PATH: "/bin", ANTHROPIC_AUTH_TOKEN: "token" },
  );
  assert.equal(env.TRIP_TOKEN, "kept");
  assert.equal(env.PATH, "/bin");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
  assert.equal(env.CLAUDE_CODE_TMPDIR, "/tmp/ens-base");
});

test("turns started while the App Server initializes send nothing before its handshake completes", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `let threads = 0, turns = 0;
on("initialize", (m) => setTimeout(() => send({ id: m.id, result: {} }), 300));
on("thread/start", (m) => send({ id: m.id, result: { thread: { id: "thread-" + ++threads } } }));
on("turn/start", (m) => {
  const id = "turn-" + ++turns;
  send({ id: m.id, result: { turn: { id } } });
  send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id, status: "completed" } } });
});`,
  );
  const outcomes = await Promise.all([
    runtime.runTurn(input, recordingHooks().hooks),
    runtime.runTurn(input, recordingHooks().hooks),
  ]);
  assert.deepEqual(outcomes, ["completed", "completed"]);
  const methods = fake.received().map((m) => m.method);
  assert.deepEqual(methods.slice(0, 2), ["initialize", "initialized"]);
  assert.equal(methods.filter((m) => m === "initialize").length, 1);
});

test("questions a turn asks before its id is known are answered under their own request ids", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
on("turn/start", (m) => {
  send({ id: 77, method: "item/tool/call", params: { ...at, callId: "c1", tool: "cab_ask_question", arguments: { question: "Which train?" } } });
  send({ id: 78, method: "item/tool/requestUserInput", params: { ...at, itemId: "item-1", questions: ${JSON.stringify(seat)} } });
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
});
on("response:78", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));`,
  );
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(input, hooks);
  await until(() => recorded.natives.length === 1);
  recorded.natives[0]?.answer({ seat: { answers: ["Window"] } });
  assert.equal(await outcome, "completed");
  assert.deepEqual(recorded.asked, [{ question: "Which train?" }]);
  const replies = fake.received().filter((m) => m.method === undefined);
  assert.deepEqual(replies.find((m) => m.id === 77)?.result, {
    contentItems: [{ type: "inputText", text: "Question recorded." }],
    success: true,
  });
  assert.deepEqual(replies.find((m) => m.id === 78)?.result, {
    answers: { seat: { answers: ["Window"] } },
  });
});

test("a retransmitted native request is asked once, and one Codex resolved itself is withdrawn and never answered", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const ask = (id, itemId) => send({ id, method: "item/tool/requestUserInput", params: { ...at, itemId, questions: ${JSON.stringify(seat)} } });
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  ask(5, "item-5");
  ask(5, "item-5");
  ask(6, "item-6");
  setTimeout(() => send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 6 } }), 100);
});
on("response:5", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));`,
  );
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(input, hooks);
  await until(() => recorded.resolved.length === 1);
  assert.deepEqual(
    recorded.natives.map((n) => n.itemId),
    ["item-5", "item-6"],
  );
  assert.deepEqual(recorded.resolved, ["item-6"]);
  // Released as the runner releases a withdrawn question: Codex already resolved it.
  recorded.natives[1]?.release();
  recorded.natives[0]?.answer({ seat: { answers: ["Window"] } });
  assert.equal(await outcome, "completed");
  const replies = fake.received().filter((m) => m.method === undefined);
  assert.deepEqual(
    replies.map((m) => m.id),
    [5],
  );
});

test("an agent message without inline text is rebuilt from its streamed deltas, and one past the bound is omitted", async (t) => {
  const { runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const delta = (itemId, delta) => send({ method: "item/agentMessage/delta", params: { ...at, itemId, delta } });
const completed = (id) => send({ method: "item/completed", params: { ...at, item: { type: "agentMessage", id } } });
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  delta("m1", "Booked for ");
  delta("m1", "7pm.");
  completed("m1");
  delta("m2", "x".repeat(70 * 1024));
  completed("m2");
  completed("m3");
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
});`,
  );
  const { hooks, recorded } = recordingHooks();
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  assert.deepEqual(recorded.items, [
    { itemId: "m1", kind: "completed", text: "Booked for 7pm." },
    { itemId: "m2", kind: "omitted", reason: "size-limit" },
    { itemId: "m3", kind: "omitted", reason: "missing-text" },
  ]);
});

test("a turn counts as dispatched once turn/start is sent, even when Codex refuses it, and not before", async (t) => {
  const { runtime, input } = await codex(
    t,
    `on("turn/start", (m) => send({ id: m.id, error: { code: -32000, message: "busy" } }));`,
  );
  const { hooks, recorded } = recordingHooks();
  await assert.rejects(runtime.runTurn(input, hooks));
  assert.equal(recorded.dispatched, 1);
  assert.deepEqual(recorded.started, []);

  const refused = await codex(
    t,
    `on("thread/start", (m) => send({ id: m.id, error: { code: -32000, message: "no thread" } }));`,
  );
  const before = recordingHooks();
  await assert.rejects(refused.runtime.runTurn(refused.input, before.hooks));
  assert.equal(before.recorded.dispatched, 0);
});

test("a request Codex resolves before the turn's id is known is withdrawn, not answered", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
on("turn/start", (m) => {
  send({ id: 9, method: "item/tool/requestUserInput", params: { ...at, itemId: "item-9", questions: ${JSON.stringify(seat)} } });
  send({ method: "serverRequest/resolved", params: { threadId: "thread-1", requestId: 9 } });
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  setTimeout(() => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }), 100);
});`,
  );
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(input, hooks);
  await until(() => recorded.resolved.length === 1);
  assert.deepEqual(recorded.resolved, ["item-9"]);
  recorded.natives[0]?.release();
  assert.equal(await outcome, "completed");
  assert.deepEqual(
    fake.received().filter((m) => m.method === undefined && m.id === 9),
    [],
  );
});

test("a streamed message that lost a fragment while too many were pending is omitted whole", async (t) => {
  const { runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const delta = (itemId, delta) => send({ method: "item/agentMessage/delta", params: { ...at, itemId, delta } });
const completed = (id) => send({ method: "item/completed", params: { ...at, item: { type: "agentMessage", id } } });
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  for (let i = 0; i < 64; i++) delta("p" + i, "pending");
  delta("x", "Do not ");
  completed("p0");
  delta("x", "book the train.");
  completed("x");
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
});`,
  );
  const { hooks, recorded } = recordingHooks();
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  assert.deepEqual(
    recorded.items.find((item) => item.itemId === "x"),
    { itemId: "x", kind: "omitted", reason: "size-limit" },
  );
});

test("an answer whose run lost the App Server right after thread/resume is not dispatched and stays owed", async (t) => {
  const fake = await fakeCodex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  send({ id: 50, method: "item/tool/call", params: { ...at, callId: "c1", tool: "cab_ask_question", arguments: { question: "Which train?" } } });
});
on("response:50", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));
// The resume succeeds, then a malformed frame arrives in the same read.
on("thread/resume", (m) => process.stdout.write(JSON.stringify({ id: m.id, result: { thread: { id: "thread-1" } } }) + "\\n{not json\\n"));`,
  );
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ agent: { runtime: "codex" } }),
  );
  const service = await AssistantService.open({
    dataDir,
    runtime: () => new CodexRuntime(fake.executable),
  });
  cleanup(t, () => service.close());
  service.start();
  const { response } = await service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    service.access(),
  );
  assert.ok(response.thread.tasks[0]);
  await until(
    async () =>
      (await service.assistant.today(service.access())).decisions.length === 1,
  );
  const open = (await service.assistant.today(service.access())).decisions[0];
  assert.ok(open);
  await service.assistant.answer(
    open.id,
    {
      commandId: randomUUID(),
      expectedRevision: open.revision,
      answers: { answer: { optionIds: [], text: "The 9:15" } },
    },
    service.access(),
    () => {},
  );
  await until(
    () =>
      (
        service.db
          .prepare("SELECT COUNT(*) AS n FROM runs WHERE state = 'failed'")
          .get() as { n: number }
      ).n === 1,
  );
  assert.deepEqual(
    service.db
      .prepare(
        "SELECT r.state, r.dispatchedAt FROM questions q JOIN runs r ON r.id = q.deliveredRunId",
      )
      .all()
      .map((row) => ({ ...row })),
    [{ state: "failed", dispatchedAt: null }],
  );
  assert.equal(
    fake.received().filter((m) => m.method === "turn/start").length,
    1,
  );
});

test("Codex offers the cab tools and routes each call to its own hook, refusing any other tool", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const call = (id, tool, args) => send({ id, method: "item/tool/call", params: { ...at, callId: "c" + id, tool, arguments: args } });
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  call(11, "cab_ask_question", { question: "Which train?", deadline: "2026-12-14T12:00:00Z", preparationMinutes: 30 });
  call(12, "cab_set_deadline", { decisionId: "d-1", deadline: null });
  call(14, "cab_create_task", { key: "visa", title: "Check the visa rules", brief: "For Japan." });
  call(17, "cab_offer_next_steps", { steps: [{ label: "Open a pull request", prompt: "Open a pull request for this branch." }] });
  call(15, "cab_file_finding", { subjects: ["policy-1"], event: "renewal", change: "v1", title: "Renew the policy", brief: "Due soon." });
  call(16, "cab_report_check_failed", { reason: "The mail API returned 503." });
  call(18, "cab_ask_standing_instruction", { text: "Always book aisle seats." });
  call(19, "cab_list_standing_instructions", {});
  call(13, "constructor", {});
});
on("response:13", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));`,
  );
  const { hooks, recorded } = recordingHooks();
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  const tools = (
    fake.received().find((m) => m.method === "thread/start") as {
      params: { dynamicTools: { name: string }[] };
    }
  ).params.dynamicTools.map((tool) => tool.name);
  assert.deepEqual(tools, [
    "cab_ask_question",
    "cab_set_deadline",
    "cab_create_task",
    "cab_offer_next_steps",
    "cab_file_finding",
    "cab_report_check_failed",
    "cab_ask_standing_instruction",
    "cab_list_standing_instructions",
  ]);
  assert.deepEqual(recorded.asked, [
    {
      question: "Which train?",
      deadline: "2026-12-14T12:00:00Z",
      preparationMinutes: 30,
    },
  ]);
  assert.deepEqual(recorded.deadlines, [{ decisionId: "d-1", deadline: null }]);
  assert.deepEqual(recorded.created, [
    { key: "visa", title: "Check the visa rules", brief: "For Japan." },
  ]);
  const replies = new Map(
    fake
      .received()
      .filter((m) => m.method === undefined)
      .map((m) => [m.id, m.result]),
  );
  assert.deepEqual(replies.get(12), {
    contentItems: [{ type: "inputText", text: "Deadline set." }],
    success: true,
  });
  assert.deepEqual(replies.get(14), {
    contentItems: [{ type: "inputText", text: "Task started." }],
    success: true,
  });
  assert.deepEqual(recorded.requested, [{ text: "Always book aisle seats." }]);
  assert.deepEqual(recorded.listed, [{}]);
  assert.deepEqual(replies.get(19), {
    contentItems: [
      { type: "inputText", text: "Standing instructions listed." },
    ],
    success: true,
  });
  assert.deepEqual(recorded.offered, [
    {
      steps: [
        {
          label: "Open a pull request",
          prompt: "Open a pull request for this branch.",
        },
      ],
    },
  ]);
  // Both runtimes offer the tool with the schema the hook enforces: three steps, no recommended flag.
  const offer = (
    fake.received().find((m) => m.method === "thread/start") as {
      params: {
        dynamicTools: {
          name: string;
          inputSchema: {
            additionalProperties: boolean;
            properties: {
              steps: {
                maxItems: number;
                items: { additionalProperties: boolean; properties: object };
              };
            };
          };
        }[];
      };
    }
  ).params.dynamicTools.find(
    (tool) => tool.name === "cab_offer_next_steps",
  )!.inputSchema;
  assert.equal(offer.additionalProperties, false);
  assert.equal(offer.properties.steps.maxItems, 3);
  assert.equal(offer.properties.steps.items.additionalProperties, false);
  assert.deepEqual(Object.keys(offer.properties.steps.items.properties), [
    "label",
    "prompt",
  ]);
  assert.deepEqual(recorded.filed, [
    {
      subjects: ["policy-1"],
      event: "renewal",
      change: "v1",
      title: "Renew the policy",
      brief: "Due soon.",
    },
  ]);
  assert.deepEqual(replies.get(15), {
    contentItems: [{ type: "inputText", text: "Finding filed." }],
    success: true,
  });
  assert.deepEqual(recorded.reported, [
    { reason: "The mail API returned 503." },
  ]);
  assert.deepEqual(replies.get(16), {
    contentItems: [{ type: "inputText", text: "Check failure recorded." }],
    success: true,
  });
  assert.deepEqual(replies.get(13), {
    contentItems: [{ type: "inputText", text: "not authorized" }],
    success: false,
  });
});

test("Codex answers a replayed tool call with its first result and applies it once, so a later call stands", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const call = (id, callId, args) => send({ id, method: "item/tool/call", params: { ...at, callId, tool: "cab_set_deadline", arguments: args } });
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  call(21, "a", { decisionId: "d-1", deadline: "2026-12-14T12:00:00Z" });
  call(22, "b", { decisionId: "d-1", deadline: "2026-12-14T09:00:00Z", preparationMinutes: 30 });
  call(23, "a", { decisionId: "d-1", deadline: "2026-12-14T12:00:00Z" });
});
on("response:23", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));`,
  );
  const { hooks, recorded } = recordingHooks();
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  assert.deepEqual(recorded.deadlines, [
    { decisionId: "d-1", deadline: "2026-12-14T12:00:00Z" },
    {
      decisionId: "d-1",
      deadline: "2026-12-14T09:00:00Z",
      preparationMinutes: 30,
    },
  ]);
  const replies = new Map(
    fake
      .received()
      .filter((m) => m.method === undefined)
      .map((m) => [m.id, m.result]),
  );
  assert.deepEqual(replies.get(23), replies.get(21));
});

test("Codex runs another tool under a replayed callId as its own call, never answering with the first tool's result", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const call = (id, tool, args) => send({ id, method: "item/tool/call", params: { ...at, callId: "a", tool, arguments: args } });
const deadline = { decisionId: "d-1", deadline: "2026-12-14T12:00:00Z" };
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  call(31, "cab_set_deadline", deadline);
  call(32, "cab_set_deadline", deadline);
  call(33, "cab_ask_question", { question: "Which train?" });
});
on("response:33", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));`,
  );
  const { hooks, recorded } = recordingHooks();
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  assert.deepEqual(recorded.deadlines, [
    { decisionId: "d-1", deadline: "2026-12-14T12:00:00Z" },
  ]);
  assert.deepEqual(recorded.asked, [{ question: "Which train?" }]);
  const replies = new Map(
    fake
      .received()
      .filter((m) => m.method === undefined)
      .map((m) => [m.id, m.result]),
  );
  const deadlineSet = {
    contentItems: [{ type: "inputText", text: "Deadline set." }],
    success: true,
  };
  assert.deepEqual(replies.get(31), deadlineSet);
  assert.deepEqual(replies.get(32), deadlineSet);
  assert.deepEqual(replies.get(33), {
    contentItems: [{ type: "inputText", text: "Question recorded." }],
    success: true,
  });
});

/**
 * A fake App Server that records its pid once ready. A stubborn one ignores SIGTERM and survives
 * stdin EOF, so only SIGKILL ends it; a watchdog ends any that a failed test leaks.
 */
async function pidFake(t: TestContext, options: { stubborn: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), "cab-fake-pid-"));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, "pid");
  const termFile = join(dir, "sigterm");
  let pid: number | undefined;
  const fake = await fakeCodex(
    t,
    `const fs = await import("node:fs");
setTimeout(() => process.exit(0), 30_000).unref();
${
  options.stubborn
    ? `process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(termFile)}, "1"));
setInterval(() => {}, 1000);`
    : ""
}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));`,
  );
  return {
    fake,
    /** Waits until the fake has installed its handlers and written its pid. */
    ready: async () => {
      await until(() =>
        readFile(pidFile, "utf8").then(
          (v) => v !== "",
          () => false,
        ),
      );
      pid = Number(await readFile(pidFile, "utf8"));
    },
    alive: () => {
      if (pid === undefined) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
    /** Whether the fake has received SIGTERM. */
    termed: () =>
      readFile(termFile, "utf8").then(
        () => true,
        () => false,
      ),
  };
}

test("a service closing while the App Server ignores SIGTERM keeps its lock until the grace period kills it", async (t) => {
  const app = await pidFake(t, { stubborn: true });
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ agent: { runtime: "codex" } }),
  );
  const service = await AssistantService.open({
    dataDir,
    runtime: () => new CodexRuntime(app.fake.executable, { exitGraceMs: 4000 }),
  });
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= service.close());
  cleanup(t, () => close().catch(() => {}));
  service.start();
  await service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    service.access(),
  );
  await app.ready();
  let closed = false;
  const done = close().then(() => {
    closed = true;
  });
  done.catch(() => {});
  await until(app.termed);
  assert.ok(app.alive());
  assert.equal(closed, false);
  await assert.rejects(
    AssistantService.open({ dataDir }),
    /Another cab-assistant is serving this data directory/,
  );
  // The fake exits on its own after 30s, so the bound shows that SIGKILL ended it.
  let deadline: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      done,
      new Promise((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error("close never escalated to SIGKILL")),
          15_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
  assert.equal(app.alive(), false);
});

test("stopping a cooperative App Server returns once it exits, without a kill", async (t) => {
  const app = await pidFake(t, { stubborn: false });
  const runtime = new CodexRuntime(app.fake.executable, {
    exitGraceMs: 10_000,
  });
  cleanup(t, () => runtime.stop());
  const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  const turn = runtime
    .runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Plan the trip" }),
        agent: { runtime: "codex" },
        env: {},
      },
      recordingHooks().hooks,
    )
    .catch(() => {});
  await app.ready();
  const started = Date.now();
  await runtime.stop();
  await turn;
  assert.equal(app.alive(), false);
  assert.ok(Date.now() - started < 5000);
});

test("Claude offers the cab tools on its cab MCP server, each calling its own hook", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
  let servers: Record<string, unknown> | undefined;
  const runtime = new ClaudeRuntime({
    executable: async () => "/nonexistent/claude",
    query: ((params: { options: { mcpServers: Record<string, unknown> } }) => {
      servers = params.options.mcpServers;
      return (async function* () {
        yield { type: "result", subtype: "success", is_error: false };
      })();
    }) as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
    >,
    baseRoot,
  });
  cleanup(t, () => runtime.stop());
  const { hooks, recorded } = recordingHooks();
  assert.equal(
    await runtime.runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Plan the trip" }),
        agent: { runtime: "claude" },
        env: {},
      },
      hooks,
    ),
    "completed",
  );
  // The SDK server's registered tools, as the MCP server holds them.
  assert.ok(servers);
  const tools = (
    servers.cab as {
      instance: {
        _registeredTools: Record<
          string,
          { handler: (args: unknown) => Promise<unknown> }
        >;
      };
    }
  ).instance._registeredTools;
  assert.deepEqual(Object.keys(tools), [
    "cab_ask_question",
    "cab_set_deadline",
    "cab_create_task",
    "cab_offer_next_steps",
    "cab_file_finding",
    "cab_report_check_failed",
    "cab_ask_standing_instruction",
    "cab_list_standing_instructions",
  ]);
  const args = {
    key: "visa",
    title: "Check the visa rules",
    brief: "For Japan.",
  };
  assert.deepEqual(await tools.cab_create_task!.handler(args), {
    content: [{ type: "text", text: "Task started." }],
  });
  assert.deepEqual(recorded.created, [args]);
  const offered = {
    steps: [{ label: "Open a pull request", prompt: "Open it." }],
  };
  assert.deepEqual(await tools.cab_offer_next_steps!.handler(offered), {
    content: [{ type: "text", text: "Next steps offered." }],
  });
  assert.deepEqual(recorded.offered, [offered]);
  const finding = {
    subjects: ["policy-1"],
    event: "renewal",
    change: "v1",
    title: "Renew the policy",
    brief: "Due soon.",
  };
  assert.deepEqual(await tools.cab_file_finding!.handler(finding), {
    content: [{ type: "text", text: "Finding filed." }],
  });
  assert.deepEqual(recorded.filed, [finding]);
  assert.deepEqual(
    await tools.cab_report_check_failed!.handler({ reason: "Source down." }),
    { content: [{ type: "text", text: "Check failure recorded." }] },
  );
  assert.deepEqual(recorded.reported, [{ reason: "Source down." }]);
  assert.deepEqual(
    await tools.cab_ask_standing_instruction!.handler({
      text: "Always book aisle seats.",
    }),
    { content: [{ type: "text", text: "Request recorded." }] },
  );
  assert.deepEqual(recorded.requested, [{ text: "Always book aisle seats." }]);
  assert.deepEqual(await tools.cab_list_standing_instructions!.handler({}), {
    content: [{ type: "text", text: "Standing instructions listed." }],
  });
  assert.deepEqual(recorded.listed, [{}]);
});

test("Claude turns load only the service user's settings, none when evidence isolation is on, and take the model only from the agent", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
  const optionsOf = async (
    isolated: boolean | undefined,
    model?: string,
  ): Promise<Record<string, unknown>> => {
    let captured: Record<string, unknown> | undefined;
    const runtime = new ClaudeRuntime({
      executable: async () => "/nonexistent/claude",
      query: ((params: { options: Record<string, unknown> }) => {
        captured = params.options;
        return (async function* () {
          yield { type: "result", subtype: "success", is_error: false };
        })();
      }) as unknown as NonNullable<
        NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
      >,
      baseRoot,
      ...(isolated === undefined ? {} : { isolated }),
    });
    cleanup(t, () => runtime.stop());
    await runtime.runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Say ok" }),
        agent: { runtime: "claude", ...(model ? { model } : {}) },
        env: {},
      },
      recordingHooks().hooks,
    );
    assert.ok(captured);
    return captured;
  };
  const before = process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION;
  cleanup(t, () => {
    if (before === undefined)
      delete process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION;
    else process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION = before;
  });

  delete process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION;
  const plain = await optionsOf(undefined, "claude-haiku-5-5");
  assert.deepEqual(plain.settingSources, ["user"]);
  assert.ok(!("strictMcpConfig" in plain));
  assert.equal(plain.model, "claude-haiku-5-5");
  assert.ok(!("model" in (await optionsOf(undefined))));

  const isolated = await optionsOf(true, "claude-haiku-5-5");
  assert.deepEqual(isolated.settingSources, []);
  assert.equal(isolated.model, "claude-haiku-5-5");

  // Only the exact value "1" turns it on.
  process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION = "true";
  assert.deepEqual((await optionsOf(undefined)).settingSources, ["user"]);
  process.env.CAB_ASSISTANT_EVIDENCE_ISOLATION = "1";
  assert.deepEqual((await optionsOf(undefined)).settingSources, []);
});

test("a Codex cab_create_task whose write fails is answered as a tool error, and the turn and service go on", async (t) => {
  const fake = await fakeCodex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
const call = (id, tool, args) => send({ id, method: "item/tool/call", params: { ...at, callId: "c" + id, tool, arguments: args } });
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  call(21, "cab_create_task", { key: "visa", title: "Check the visa rules", brief: "For Japan." });
});
on("response:21", () => call(22, "cab_ask_question", { question: "Which train?" }));
on("response:22", () => {
  send({ method: "item/completed", params: { ...at, item: { id: "m1", type: "agentMessage", text: "Asked about the train." } } });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
});`,
  );
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ agent: { runtime: "codex" } }),
  );
  const service = await AssistantService.open({
    dataDir,
    runtime: () => new CodexRuntime(fake.executable),
  });
  cleanup(t, () => service.close());
  // The real store fails every origin write, as a full disk would.
  service.db.exec(
    "CREATE TEMP TRIGGER fail_origin BEFORE INSERT ON task_origins BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const warn = t.mock.method(console, "warn", () => {});
  service.start();
  const { response } = await service.assistant.start(
    { commandId: randomUUID(), text: "Plan the trip" },
    service.access(),
  );
  const taskId = response.thread.tasks[0]!.id;
  await until(
    () =>
      (
        service.db
          .prepare("SELECT state FROM runs WHERE taskId = ?")
          .get(taskId) as { state: string } | undefined
      )?.state === "done",
  );
  // One fixed warning, with no error text or arguments.
  assert.deepEqual(
    warn.mock.calls.map((c) => c.arguments),
    [["cab-assistant: a task could not be recorded"]],
  );
  const replies = new Map(
    fake
      .received()
      .filter((m) => m.method === undefined)
      .map((m) => [m.id, m.result]),
  );
  assert.deepEqual(replies.get(21), {
    contentItems: [
      {
        type: "inputText",
        text: "Request refused. The task couldn't be recorded; try again later.",
      },
    ],
    success: false,
  });
  // A later call in the same turn is answered, and the service keeps serving.
  assert.equal(
    (replies.get(22) as { success: boolean } | undefined)?.success,
    true,
  );
  const read = await service.assistant.read(
    response.thread.id,
    service.access(),
  );
  assert.equal(read.thread.decisions.length, 1);
  assert.equal(
    service.db.prepare("SELECT COUNT(*) AS n FROM threads").get()?.n,
    1,
  );
});

/**
 * A service on a scripted Codex whose first turn runs `scenario`: `at` names its thread and turn,
 * `call(id, tool, args)` makes a tool call, and `finish()` ends the turn. Later turns end at once.
 */
async function codexService(t: TestContext, scenario: string) {
  const fake = await fakeCodex(
    t,
    `let threads = 0, turns = 0;
const at = { threadId: "thread-1", turnId: "turn-1" };
const call = (id, tool, args) => send({ id, method: "item/tool/call", params: { ...at, callId: "c" + id, tool, arguments: args } });
const finish = () => {
  send({ method: "item/completed", params: { ...at, item: { id: "m1", type: "agentMessage", text: "Done." } } });
  send({ method: "turn/completed", params: { threadId: at.threadId, turn: { id: at.turnId, status: "completed" } } });
};
on("thread/start", (m) => send({ id: m.id, result: { thread: { id: "thread-" + ++threads } } }));
on("turn/start", (m) => {
  const id = "turn-" + ++turns;
  send({ id: m.id, result: { turn: { id } } });
  if (turns === 1) return start();
  send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id, status: "completed" } } });
});
${scenario}`,
  );
  const dataDir = await mkdtemp(join(tmpdir(), "cab-assistant-"));
  cleanup(t, () => rm(dataDir, { recursive: true, force: true }));
  await writeFile(
    join(dataDir, "config.json"),
    JSON.stringify({ agent: { runtime: "codex" } }),
  );
  const service = await AssistantService.open({
    dataDir,
    runtime: () => new CodexRuntime(fake.executable),
  });
  cleanup(t, () => service.close());
  const warn = t.mock.method(console, "warn", () => {});
  service.start();
  const run = async (text: string) => {
    const { response } = await service.assistant.start(
      { commandId: randomUUID(), text },
      service.access(),
    );
    const taskId = response.thread.tasks[0]!.id;
    const state = () =>
      (
        service.db
          .prepare("SELECT state FROM runs WHERE taskId = ?")
          .get(taskId) as { state: string } | undefined
      )?.state;
    await until(() => state() === "done" || state() === "failed");
    return { threadId: response.thread.id, state: state() };
  };
  const replies = () =>
    new Map(
      fake
        .received()
        .filter((m) => m.method === undefined)
        .map((m) => [
          m.id,
          m.result as { success: boolean; contentItems: { text: string }[] },
        ]),
    );
  const warnings = () => warn.mock.calls.map((c) => c.arguments);
  // Reads and a new start still work once the failure is over.
  const serves = async (threadId: string) => {
    assert.equal(
      (await service.assistant.read(threadId, service.access())).thread.id,
      threadId,
    );
    assert.equal((await run("Book a table for Friday")).state, "done");
  };
  return { service, run, replies, warnings, serves };
}

test("a Codex cab_ask_question whose write fails is answered as a tool error, and the turn and service go on", async (t) => {
  const s = await codexService(
    t,
    `const start = () => call(21, "cab_ask_question", { question: "Which train?" });
on("response:21", () => call(22, "cab_set_deadline", { decisionId: "missing", deadline: null }));
on("response:22", finish);`,
  );
  // The real store fails every question write, as a full disk would.
  s.service.db.exec(
    "CREATE TEMP TRIGGER fail_question BEFORE INSERT ON questions BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const { threadId, state } = await s.run("Plan the trip");
  assert.equal(state, "done");
  assert.deepEqual(s.replies().get(21), {
    contentItems: [
      {
        type: "inputText",
        text: "Request refused. The question couldn't be recorded; try again later.",
      },
    ],
    success: false,
  });
  // A later call in the same turn is answered.
  assert.match(
    s.replies().get(22)?.contentItems[0]?.text ?? "",
    /not an open decision/,
  );
  assert.deepEqual(s.warnings(), [
    ["cab-assistant: a question could not be recorded"],
  ]);
  assert.equal(
    s.service.db.prepare("SELECT COUNT(*) AS n FROM questions").get()?.n,
    0,
  );
  await s.serves(threadId);
});

test("a Codex cab_set_deadline whose write fails is answered as a tool error, and the turn and service go on", async (t) => {
  const s = await codexService(
    t,
    `const start = () => call(21, "cab_ask_question", { question: "Which train?" });
on("response:21", (m) => call(22, "cab_set_deadline", { decisionId: /decision (\\S+)\\./.exec(m.result.contentItems[0].text)[1], deadline: "2026-12-20T09:00:00Z" }));
on("response:22", () => call(23, "cab_ask_question", { question: "And the return?" }));
on("response:23", finish);`,
  );
  s.service.db.exec(
    "CREATE TEMP TRIGGER fail_deadline BEFORE UPDATE OF deadline ON questions BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const { threadId, state } = await s.run("Plan the trip");
  assert.equal(state, "done");
  assert.deepEqual(s.replies().get(22), {
    contentItems: [
      {
        type: "inputText",
        text: "Request refused. The deadline couldn't be recorded; try again later.",
      },
    ],
    success: false,
  });
  assert.equal(s.replies().get(23)?.success, true);
  assert.deepEqual(s.warnings(), [
    ["cab-assistant: a deadline could not be recorded"],
  ]);
  assert.equal(
    s.service.db
      .prepare("SELECT COUNT(*) AS n FROM questions WHERE deadline IS NOT NULL")
      .get()?.n,
    0,
  );
  await s.serves(threadId);
});

test("a Codex notification whose hook throws fails its turn, not the service", async (t) => {
  const s = await codexService(t, `const start = finish;`);
  s.service.db.exec(
    "CREATE TEMP TRIGGER fail_item BEFORE INSERT ON run_items BEGIN SELECT RAISE(ABORT, 'disk full'); END",
  );
  const { threadId, state } = await s.run("Plan the trip");
  assert.equal(state, "failed");
  assert.deepEqual(s.warnings(), [
    ["cab-assistant: a Codex notification could not be handled"],
  ]);
  s.service.db.exec("DROP TRIGGER fail_item");
  await s.serves(threadId);
});

test("Codex answers a tool call or native question whose hook throws as a failure, and the turn goes on", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `const at = { threadId: "thread-1", turnId: "turn-1" };
on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  send({ id: 31, method: "item/tool/call", params: { ...at, callId: "c31", tool: "cab_ask_question", arguments: { question: "Which train?" } } });
});
on("response:31", () => send({ id: 32, method: "item/tool/requestUserInput", params: { ...at, itemId: "item-1", questions: ${JSON.stringify(seat)} } }));
on("response:32", () => send({ id: 33, method: "item/tool/call", params: { ...at, callId: "c33", tool: "cab_set_deadline", arguments: {} } }));
on("response:33", () => send({ id: 34, method: "item/tool/call", params: { ...at, callId: "c31", tool: "cab_ask_question", arguments: { question: "Which train?" } } }));
on("response:34", () => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } }));`,
  );
  const warn = t.mock.method(console, "warn", () => {});
  const { hooks } = recordingHooks();
  let asks = 0;
  hooks.ask = () => {
    asks++;
    throw new Error("secret-error-text");
  };
  hooks.native = () => {
    throw new Error("secret-error-text");
  };
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  const replies = new Map(
    fake
      .received()
      .filter((m) => m.method === undefined)
      .map((m) => [m.id, m]),
  );
  assert.deepEqual(replies.get(31)?.result, {
    contentItems: [
      {
        type: "inputText",
        text: "Request refused. The call couldn't be completed; try again later.",
      },
    ],
    success: false,
  });
  assert.ok(replies.get(32)?.error);
  assert.deepEqual(replies.get(33)?.result, {
    contentItems: [{ type: "inputText", text: "Deadline set." }],
    success: true,
  });
  // A replay of the failed call gets its refusal again, without running the hook a second time.
  assert.deepEqual(replies.get(34)?.result, replies.get(31)?.result);
  assert.equal(asks, 1);
  // One fixed warning per failure: no error text or arguments.
  assert.deepEqual(
    warn.mock.calls.map((c) => c.arguments),
    [
      ["cab-assistant: a cab tool call could not be handled"],
      ["cab-assistant: a native question could not be handled"],
    ],
  );
});

test("Claude reports a turn's result usage, with cost only for a turn that started its session, and nothing when the result has none or it is malformed", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
  let result: Record<string, unknown> = {};
  const runtime = new ClaudeRuntime({
    executable: async () => "/nonexistent/claude",
    query: (() =>
      (async function* () {
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          ...result,
        };
      })()) as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
    >,
    baseRoot,
  });
  cleanup(t, () => runtime.stop());
  const usageOf = async (
    reported: Record<string, unknown>,
    sessionId: string | null = null,
  ) => {
    result = reported;
    const { hooks, recorded } = recordingHooks();
    assert.equal(
      await runtime.runTurn(
        {
          sessionId,
          workspace,
          prompt: () => ({ text: "Check the inbox" }),
          agent: { runtime: "claude" },
          env: {},
        },
        hooks,
      ),
      "completed",
    );
    return recorded.usages;
  };
  const usage = {
    input_tokens: 100,
    output_tokens: 40,
    cache_creation_input_tokens: 20,
    cache_read_input_tokens: 300,
  };
  // Cache writes and reads count as input; the reads are the cached part.
  assert.deepEqual(await usageOf({ usage, total_cost_usd: 0.25 }), [
    {
      inputTokens: 420,
      outputTokens: 40,
      cachedInputTokens: 300,
      costUsd: 0.25,
    },
  ]);
  // A resumed session's cost includes its earlier turns, so it is not this turn's.
  assert.deepEqual(
    await usageOf({ usage, total_cost_usd: 0.25 }, randomUUID()),
    [{ inputTokens: 420, outputTokens: 40, cachedInputTokens: 300 }],
  );
  assert.deepEqual(await usageOf({}), []);
  // A crash or startup-error result's zeroed values are no report, its cost included.
  assert.deepEqual(
    await usageOf({
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
      total_cost_usd: 0,
    }),
    [],
  );
  assert.deepEqual(
    await usageOf({ usage: { input_tokens: -1, output_tokens: 4 } }),
    [],
  );
  assert.deepEqual(
    await usageOf({ usage: { input_tokens: "10", output_tokens: 4 } }),
    [],
  );
  // A malformed cost is dropped, keeping the tokens.
  assert.deepEqual(
    await usageOf({
      usage: { input_tokens: 10, output_tokens: 4 },
      total_cost_usd: "free",
    }),
    [{ inputTokens: 10, outputTokens: 4, cachedInputTokens: 0 }],
  );
});

test("a stopped Claude turn is aborted and fails, even when it then reports success", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
  let aborted: AbortSignal | undefined;
  const runtime = new ClaudeRuntime({
    executable: async () => "/nonexistent/claude",
    query: ((params: { options: { abortController: AbortController } }) => {
      aborted = params.options.abortController.signal;
      return (async function* () {
        yield { type: "system", subtype: "init" };
        await new Promise((resolve) =>
          aborted!.addEventListener("abort", resolve),
        );
        yield { type: "result", subtype: "success", is_error: false };
      })();
    }) as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
    >,
    baseRoot,
  });
  cleanup(t, () => runtime.stop());
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Read every file" }),
      agent: { runtime: "claude" },
      env: {},
      signal: stop.signal,
    },
    hooks,
  );
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.equal(aborted?.aborted, true);
  // The SDK's stream closed, so Claude Code exited.
  assert.deepEqual(recorded.halted, ["ended"]);
});

test("a stopped Codex turn is interrupted by its thread and turn id, its commands cleaned, and fails when Codex ends it", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));
on("turn/interrupt", (m) => {
  send({ id: m.id, result: {} });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
});`,
  );
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(
    fake
      .received()
      .filter((m) => m.method === "turn/interrupt")
      .map((m) => m.params),
    [{ threadId: "thread-1", turnId: "turn-1" }],
  );
  // Codex keeps a command running past the interrupt: the thread's terminals are cleaned, then
  // listed empty, before the turn settles.
  assert.deepEqual(
    fake
      .received()
      .filter((m) => m.method?.startsWith("thread/backgroundTerminals/"))
      .map((m) => [m.method, m.params]),
    [
      ["thread/backgroundTerminals/clean", { threadId: "thread-1" }],
      ["thread/backgroundTerminals/list", { threadId: "thread-1" }],
    ],
  );
  assert.deepEqual(recorded.halted, ["ended"]);
});

test("a stopped Codex turn whose cleaned terminal takes a while to end lists until none is left, then reports its stop ended", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));
on("turn/interrupt", (m) => {
  send({ id: m.id, result: {} });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
});
let lists = 0;
on("thread/backgroundTerminals/list", (m) => send({ id: m.id, result: { data: ++lists < 3 ? [{ command: "sleep 240" }] : [] } }));`,
  );
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(recorded.halted, ["ended"]);
  const sent = fake.received().map((m) => m.method);
  assert.equal(
    sent.filter((m) => m === "thread/backgroundTerminals/clean").length,
    1,
  );
  assert.equal(
    sent.filter((m) => m === "thread/backgroundTerminals/list").length,
    3,
  );
});

for (const [name, script] of [
  [
    "a background terminal still listed after cleaning",
    `on("thread/backgroundTerminals/list", (m) => send({ id: m.id, result: { data: [{ command: "sleep 240" }] } }));`,
  ],
  [
    "cleaning that fails",
    `on("thread/backgroundTerminals/clean", (m) => send({ id: m.id, error: { code: -32600, message: "no" } }));`,
  ],
  [
    "an interrupt Codex rejects and a turn it never completes",
    `on("turn/interrupt", (m) => send({ id: m.id, error: { code: -32600, message: "no" } }));`,
  ],
  [
    "an interrupt Codex answers but a turn it never completes",
    `on("turn/interrupt", (m) => send({ id: m.id, result: {} }));`,
  ],
] as const)
  test(`a stopped Codex turn with ${name} reports its stop unconfirmed after the grace period`, async (t) => {
    const { fake, runtime, input } = await codex(
      t,
      `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));
on("turn/interrupt", (m) => {
  send({ id: m.id, result: {} });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
});
${script}`,
      { interruptGraceMs: 300 },
    );
    const stop = new AbortController();
    const { hooks, recorded } = recordingHooks();
    const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
    await until(() => recorded.started.length === 1);
    stop.abort();
    assert.equal(await outcome, "failed");
    assert.deepEqual(recorded.halted, ["unconfirmed"]);
    // Cleaned at least once, even when the result can only be unconfirmed.
    await until(() =>
      fake
        .received()
        .some((m) => m.method === "thread/backgroundTerminals/clean"),
    );
  });

test("a stopped Codex turn that never ends settles failed after the grace period, its stop unconfirmed", async (t) => {
  const fake = await fakeCodex(
    t,
    `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));`,
  );
  const runtime = new CodexRuntime(fake.executable, { interruptGraceMs: 50 });
  cleanup(t, () => runtime.stop());
  const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Plan the trip" }),
      agent: { runtime: "codex" },
      env: {},
      signal: stop.signal,
    },
    hooks,
  );
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  await until(() => fake.received().some((m) => m.method === "turn/interrupt"));
  assert.deepEqual(recorded.halted, ["unconfirmed"]);
  // Cleaned once, but not listed for a second grace period: the result can't change.
  await until(() =>
    fake
      .received()
      .some((m) => m.method === "thread/backgroundTerminals/clean"),
  );
  assert.equal(
    fake.received().some((m) => m.method === "thread/backgroundTerminals/list"),
    false,
  );
});

test("a Codex turn stopped while turn/start is answering is interrupted once its id is known", async (t) => {
  const { fake, runtime, input } = await codex(
    t,
    `on("turn/start", (m) => setTimeout(() => send({ id: m.id, result: { turn: { id: "turn-1" } } }), 300));
on("turn/interrupt", (m) => {
  send({ id: m.id, result: {} });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } });
});`,
  );
  const stop = new AbortController();
  const outcome = runtime.runTurn(
    { ...input, signal: stop.signal },
    recordingHooks().hooks,
  );
  await until(() => fake.received().some((m) => m.method === "turn/start"));
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(
    fake
      .received()
      .filter((m) => m.method === "turn/interrupt")
      .map((m) => m.params),
    [{ threadId: "thread-1", turnId: "turn-1" }],
  );
});

test("a Codex turn stopped while turn/start outlasts the grace period settles failed unconfirmed, and the late reply is still halted", async (t) => {
  const fake = await fakeCodex(
    t,
    `on("turn/start", (m) => setTimeout(() => send({ id: m.id, result: { turn: { id: "turn-late" } } }), 1000));
on("turn/interrupt", (m) => {
  send({ id: m.id, result: {} });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-late", status: "interrupted" } } });
});`,
  );
  const runtime = new CodexRuntime(fake.executable, { interruptGraceMs: 50 });
  cleanup(t, () => runtime.stop());
  const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Plan the trip" }),
      agent: { runtime: "codex" },
      env: {},
      signal: stop.signal,
    },
    hooks,
  );
  await until(() => fake.received().some((m) => m.method === "turn/start"));
  const stoppedAt = Date.now();
  stop.abort();
  assert.equal(await outcome, "failed");
  // Settled by the grace period, not by the reply a second later.
  assert.ok(Date.now() - stoppedAt < 800);
  assert.deepEqual(recorded.started, []);
  assert.deepEqual(recorded.halted, ["unconfirmed"]);
  await until(() => recorded.halted.length === 2);
  assert.deepEqual(recorded.halted, ["unconfirmed", "ended"]);
  assert.deepEqual(
    fake
      .received()
      .filter((m) => m.method === "turn/interrupt")
      .map((m) => m.params),
    [{ threadId: "thread-1", turnId: "turn-late" }],
  );
});

test("a Codex turn stopped while turn/start is answering, which Codex then refuses, reports its stop ended", async (t) => {
  const { runtime, input } = await codex(
    t,
    `on("turn/start", (m) => setTimeout(() => send({ id: m.id, error: { code: -32600, message: "refused" } }), 300));`,
  );
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.dispatched === 1);
  stop.abort();
  await assert.rejects(outcome);
  // No turn started, so nothing of it can still run.
  assert.deepEqual(recorded.halted, ["ended"]);
});

test("a Codex turn that runs to its end reports no stop", async (t) => {
  const { runtime, input } = await codex(
    t,
    `on("turn/start", (m) => {
  send({ id: m.id, result: { turn: { id: "turn-1" } } });
  send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
});`,
  );
  const { hooks, recorded } = recordingHooks();
  assert.equal(await runtime.runTurn(input, hooks), "completed");
  assert.deepEqual(recorded.halted, []);
});

test("a stopped Claude turn reports its stop ended only once the Claude Code process exited, after its stream closed", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
  let streamClosed = 0;
  const runtime = new ClaudeRuntime({
    executable: async () => "/nonexistent/claude",
    query: ((params: {
      options: {
        abortController: AbortController;
        spawnClaudeCodeProcess: (o: {
          command: string;
          args: string[];
          env: NodeJS.ProcessEnv;
        }) => unknown;
      };
    }) => {
      const { options } = params;
      // A process that outlives the stream by 500 ms.
      options.spawnClaudeCodeProcess({
        command: process.execPath,
        args: ["-e", "setTimeout(() => {}, 500)"],
        env: process.env,
      });
      return (async function* () {
        yield { type: "system", subtype: "init" };
        await new Promise((resolve) =>
          options.abortController.signal.addEventListener("abort", resolve),
        );
        streamClosed = Date.now();
      })();
    }) as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
    >,
    baseRoot,
  });
  cleanup(t, () => runtime.stop());
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Read every file" }),
      agent: { runtime: "claude" },
      env: {},
      signal: stop.signal,
    },
    hooks,
  );
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(recorded.halted, ["ended"]);
  assert.ok(Date.now() - streamClosed >= 300);
});

test("a stopped Codex turn whose interrupt Codex rejects is still confirmed once Codex completes the turn", async (t) => {
  const { runtime, input } = await codex(
    t,
    `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));
on("turn/interrupt", (m) => {
  send({ id: m.id, error: { code: -32600, message: "no" } });
  setTimeout(() => send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } } }), 50);
});`,
  );
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(recorded.halted, ["ended"]);
});

for (const [name, script, result] of [
  [
    "exits with code 0 on SIGTERM",
    `process.on("SIGTERM", () => process.exit(0));`,
    "ended",
  ],
  // An unhandled SIGTERM runs no cleanup, as a launcher that does not forward it shows.
  ["is ended by an unhandled SIGTERM", "", "unconfirmed"],
  [
    "exits with code 1 on SIGTERM",
    `process.on("SIGTERM", () => process.exit(1));`,
    "unconfirmed",
  ],
  [
    "had to be killed with SIGKILL",
    `process.on("SIGTERM", () => {});`,
    "unconfirmed",
  ],
] as const)
  test(`a stopped Codex turn whose App Server is lost and ${name} reports its stop ${result}`, async (t) => {
    const fake = await fakeCodex(
      t,
      `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));
${script}`,
    );
    const runtime = new CodexRuntime(fake.executable, {
      interruptGraceMs: 5000,
      exitGraceMs: 200,
    });
    const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
    cleanup(t, () => rm(workspace, { recursive: true, force: true }));
    const stop = new AbortController();
    const { hooks, recorded } = recordingHooks();
    const outcome = runtime.runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Plan the trip" }),
        agent: { runtime: "codex" },
        env: {},
        signal: stop.signal,
      },
      hooks,
    );
    await until(() => recorded.started.length === 1);
    stop.abort();
    await until(() =>
      fake.received().some((m) => m.method === "turn/interrupt"),
    );
    // The service stops while the turn is ending.
    await runtime.stop();
    assert.equal(await outcome, "failed");
    assert.deepEqual(recorded.halted, [result]);
  });

test("a stopped Claude turn whose Claude Code process had to be killed with SIGKILL reports its stop unconfirmed", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
  const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
  cleanup(t, () => rm(workspace, { recursive: true, force: true }));
  cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
  const runtime = new ClaudeRuntime({
    executable: async () => "/nonexistent/claude",
    query: ((params: {
      options: {
        abortController: AbortController;
        spawnClaudeCodeProcess: (o: {
          command: string;
          args: string[];
          env: NodeJS.ProcessEnv;
        }) => import("node:child_process").ChildProcess;
      };
    }) => {
      const { options } = params;
      // A hung Claude Code: it ignores SIGTERM, so the SDK's SIGKILL ends it.
      const child = options.spawnClaudeCodeProcess({
        command: process.execPath,
        args: [
          "-e",
          'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("up")',
        ],
        env: process.env,
      });
      return (async function* () {
        await new Promise((resolve) => child.stdout!.once("data", resolve));
        yield { type: "system", subtype: "init" };
        await new Promise((resolve) =>
          options.abortController.signal.addEventListener("abort", resolve),
        );
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 100);
      })();
    }) as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
    >,
    baseRoot,
  });
  cleanup(t, () => runtime.stop());
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn(
    {
      sessionId: null,
      workspace,
      prompt: () => ({ text: "Read every file" }),
      agent: { runtime: "claude" },
      env: {},
      signal: stop.signal,
    },
    hooks,
  );
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(recorded.halted, ["unconfirmed"]);
});

test("a Codex turn stopped while turn/start is never answered reports its stop unconfirmed at the grace period and again when the request times out", async (t) => {
  const { runtime, input } = await codex(t, "", {
    interruptGraceMs: 50,
    requestTimeoutMs: 300,
  });
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.dispatched === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  assert.deepEqual(recorded.halted, ["unconfirmed"]);
  // An unanswered `turn/start` may still have started the turn: never ended.
  await until(() => recorded.halted.length === 2);
  assert.deepEqual(recorded.halted, ["unconfirmed", "unconfirmed"]);
});

test("a stopped Codex turn whose turn/start times out within the grace period fails, its stop unconfirmed", async (t) => {
  const { runtime, input } = await codex(t, "", {
    interruptGraceMs: 2000,
    // Also covers starting the fake Codex process, which is slow under load.
    requestTimeoutMs: 1000,
  });
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.dispatched === 1);
  stop.abort();
  await assert.rejects(outcome, /turn\/start timed out/);
  assert.deepEqual(recorded.halted, ["unconfirmed"]);
});

test("a stopped Codex turn whose App Server crashes while the stop is ending reports its stop unconfirmed", async (t) => {
  const { runtime, input } = await codex(
    t,
    `on("turn/start", (m) => send({ id: m.id, result: { turn: { id: "turn-1" } } }));
on("turn/interrupt", () => process.exit(1));`,
  );
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.started.length === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  // A crashed server ends none of the commands it ran.
  assert.deepEqual(recorded.halted, ["unconfirmed"]);
});

for (const [name, script, result] of [
  [
    "exits 143 on the SDK's SIGTERM",
    'process.on("SIGTERM", () => process.exit(143));',
    "ended",
  ],
  // An unhandled SIGTERM runs no cleanup, as a wrapper script that does not `exec` shows.
  ["is ended by an unhandled SIGTERM", "", "unconfirmed"],
  [
    "crashes on the SDK's SIGTERM",
    'process.on("SIGTERM", () => process.exit(1));',
    "unconfirmed",
  ],
  ["never exits", 'process.on("SIGTERM", () => {});', "unconfirmed"],
] as const)
  test(`a stopped Claude turn whose Claude Code process ${name} reports its stop ${result}`, async (t) => {
    const workspace = await mkdtemp(join(tmpdir(), "cab-claude-workspace-"));
    const baseRoot = await mkdtemp(join(tmpdir(), "cab-claude-base-"));
    cleanup(t, () => rm(workspace, { recursive: true, force: true }));
    cleanup(t, () => rm(baseRoot, { recursive: true, force: true }));
    let child: import("node:child_process").ChildProcess | undefined;
    cleanup(t, () => child?.kill("SIGKILL"));
    const runtime = new ClaudeRuntime({
      executable: async () => "/nonexistent/claude",
      exitWaitMs: 300,
      query: ((params: {
        options: {
          abortController: AbortController;
          spawnClaudeCodeProcess: (o: {
            command: string;
            args: string[];
            env: NodeJS.ProcessEnv;
          }) => import("node:child_process").ChildProcess;
        };
      }) => {
        const { options } = params;
        child = options.spawnClaudeCodeProcess({
          command: process.execPath,
          args: [
            "-e",
            `${script} setInterval(() => {}, 1000); console.log("up")`,
          ],
          env: process.env,
        });
        const spawned = child;
        return (async function* () {
          await new Promise((resolve) => spawned.stdout!.once("data", resolve));
          yield { type: "system", subtype: "init" };
          await new Promise((resolve) =>
            options.abortController.signal.addEventListener("abort", resolve),
          );
          // As the SDK does after closing the process's input.
          spawned.kill("SIGTERM");
        })();
      }) as unknown as NonNullable<
        NonNullable<ConstructorParameters<typeof ClaudeRuntime>[0]>["query"]
      >,
      baseRoot,
    });
    cleanup(t, () => runtime.stop());
    const stop = new AbortController();
    const { hooks, recorded } = recordingHooks();
    const outcome = runtime.runTurn(
      {
        sessionId: null,
        workspace,
        prompt: () => ({ text: "Read every file" }),
        agent: { runtime: "claude" },
        env: {},
        signal: stop.signal,
      },
      hooks,
    );
    await until(() => recorded.started.length === 1);
    stop.abort();
    assert.equal(await outcome, "failed");
    assert.deepEqual(recorded.halted, [result]);
  });

test("a Codex turn stopped while turn/start is answering, whose late reply is malformed, reports its stop unconfirmed", async (t) => {
  const { runtime, input } = await codex(
    t,
    `on("turn/start", (m) => setTimeout(() => send({ id: m.id, result: { turn: {} } }), 300));`,
    { interruptGraceMs: 50 },
  );
  const stop = new AbortController();
  const { hooks, recorded } = recordingHooks();
  const outcome = runtime.runTurn({ ...input, signal: stop.signal }, hooks);
  await until(() => recorded.dispatched === 1);
  stop.abort();
  assert.equal(await outcome, "failed");
  // Whatever turn it started, if any, can't be named to interrupt.
  await until(() => recorded.halted.length === 2);
  assert.deepEqual(recorded.halted, ["unconfirmed", "unconfirmed"]);
});
