import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { turnEnvironment } from "../server/claude.js";
import { CodexRuntime } from "../server/codex.js";
import type { TurnInput } from "../server/runtime.js";
import { fakeCodex, recordingHooks, until } from "./fixtures.js";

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

async function codex(t: TestContext, script: string) {
  const fake = await fakeCodex(t, script);
  const runtime = new CodexRuntime(fake.executable);
  t.after(() => runtime.stop());
  const workspace = await mkdtemp(join(tmpdir(), "cab-codex-workspace-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const input: TurnInput = {
    sessionId: null,
    workspace,
    prompt: "Plan the trip",
    agent: { runtime: "codex" },
    env: {},
  };
  return { fake, runtime, input };
}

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
