import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { structuredAnswerDigest } from "../../src/core/structured-questions.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import {
  CodexRuntime,
  executionPolicy,
  maxAppServerLineBytes,
  type RuntimeConversationEvent,
  type RuntimeDiagnosticEvent,
  type SandboxEscalationEvent,
} from "../../src/standalone/codex.js";
import {
  closeRuntimeSafetyFixtures,
  persistRuntimeOutcome,
  persistRuntimeQuestion,
  runtimeSafetyFixture,
} from "../fixtures/runtime-safety.js";
import { QUIET_WINDOW_MS } from "../fixtures/until.js";

type TestRuntimeOptions = Omit<
  NonNullable<ConstructorParameters<typeof CodexRuntime>[1]>,
  "safety"
>;
type TestRuntimeSafety = ReturnType<typeof runtimeSafetyFixture>["safety"];
type TerminalRecord = {
  input: Parameters<TestRuntimeSafety["recordTerminal"]>[0];
  result: ReturnType<TestRuntimeSafety["recordTerminal"]>;
};
const runtimeFixtures = new WeakMap<
  CodexRuntime,
  {
    fixture: ReturnType<typeof runtimeSafetyFixture>;
    safetyPort: TestRuntimeSafety;
    bindTurn: (threadId: string, turnId: string, generation: string) => string;
    terminalRecords: () => TerminalRecord[];
  }
>();

function newTestRuntime(
  executable?: string,
  options: TestRuntimeOptions = {},
): CodexRuntime {
  const fixture = runtimeSafetyFixture();
  const terminalRecords: TerminalRecord[] = [];
  const safety = {
    ...fixture.safety,
    recordTerminal: (
      input: Parameters<typeof fixture.safety.recordTerminal>[0],
    ) => {
      const result = fixture.safety.recordTerminal(input);
      terminalRecords.push({ input, result });
      return result;
    },
  };
  const runtime = new CodexRuntime(executable, {
    ...options,
    safety,
  });
  const onUserInputRequest = runtime.onUserInputRequest.bind(runtime);
  runtime.onUserInputRequest = (listener) =>
    onUserInputRequest((request) => {
      persistRuntimeQuestion(fixture, request);
      listener(request);
    });
  const onUserInputOutcome = runtime.onUserInputOutcome.bind(runtime);
  runtime.onUserInputOutcome = (listener) =>
    onUserInputOutcome((outcome) => {
      persistRuntimeOutcome(fixture, outcome);
      listener(outcome);
    });
  const replyUserInput = runtime.replyUserInput.bind(runtime);
  runtime.replyUserInput = (identity, reply, beforeWrite) =>
    replyUserInput(identity, reply, () => {
      beforeWrite();
      const question = fixture.coordination.runtimeQuestionByEndpoint(identity);
      if (!question) throw new Error("Runtime test question was not persisted");
      if (!question.answers)
        fixture.coordination.answerRuntimeQuestion({
          actor: "operator",
          key: randomUUID(),
          taskId: question.taskId,
          interactionId: question.interactionId,
          expectedRevision: question.revision,
          answers: reply.answers,
        });
      return fixture.coordination.beginRuntimeReply(
        question.interactionId,
        identity,
      );
    });
  const boundTurns = new Set<string>();
  const bindTurn = (threadId: string, turnId: string, generation: string) => {
    const key = `${threadId}\u0000${turnId}`;
    if (boundTurns.has(key)) return "already-bound";
    const workId = fixture.bindTurn(threadId, turnId, generation);
    boundTurns.add(key);
    return workId;
  };
  runtimeFixtures.set(runtime, {
    fixture,
    safetyPort: safety,
    bindTurn,
    terminalRecords: () => terminalRecords.map((entry) => ({ ...entry })),
  });
  // Direct receive tests model the current owned child without spawning it.
  (runtime as unknown as { nativeGeneration: string }).nativeGeneration =
    "runtime-test-generation";
  const startTurn = runtime.startTurn.bind(runtime);
  runtime.startTurn = async (threadId, workspace, prompt, settings, policy) => {
    const turnId = await startTurn(
      threadId,
      workspace,
      prompt,
      settings,
      policy,
    );
    const generation = (runtime as unknown as { nativeGeneration?: string })
      .nativeGeneration;
    if (!generation) throw new Error("Runtime test generation unavailable");
    bindTurn(threadId, turnId, generation);
    return turnId;
  };
  const internal = runtime as unknown as {
    child?: ChildProcessWithoutNullStreams;
    nativeGeneration?: string;
    receive(child: ChildProcessWithoutNullStreams, line: string): void;
  };
  const receive = internal.receive.bind(runtime);
  internal.receive = (child, line) => {
    if (child === internal.child && internal.nativeGeneration) {
      try {
        const message = JSON.parse(line) as {
          method?: string;
          params?: { threadId?: unknown; turnId?: unknown };
        };
        if (
          message.method === "item/tool/requestUserInput" &&
          typeof message.params?.threadId === "string" &&
          typeof message.params.turnId === "string"
        )
          bindTurn(
            message.params.threadId,
            message.params.turnId,
            internal.nativeGeneration,
          );
      } catch {
        // Let the production parser report malformed test input.
      }
    }
    receive(child, line);
  };
  return runtime;
}

function bindTestTurn(runtime: CodexRuntime, threadId: string, turnId: string) {
  const generation = (runtime as unknown as { nativeGeneration?: string })
    .nativeGeneration;
  if (!generation) throw new Error("Runtime test generation unavailable");
  const fixture = runtimeFixtures.get(runtime);
  if (!fixture) throw new Error("Runtime test safety fixture unavailable");
  return fixture.bindTurn(threadId, turnId, generation);
}

test.after(closeRuntimeSafetyFixtures);

test("conflicting and identity-free terminal reports are surfaced as anomalies", async () => {
  const runtime = newTestRuntime();
  bindTestTurn(runtime, "thread", "turn");
  const anomalies: string[] = [];
  runtime.onTerminalAnomaly((event) => anomalies.push(event.reason));
  const child = {} as ChildProcessWithoutNullStreams;
  (runtime as unknown as { child: ChildProcessWithoutNullStreams }).child =
    child;
  const receive = (message: unknown) =>
    (
      runtime as unknown as {
        receive(child: ChildProcessWithoutNullStreams, line: string): void;
      }
    ).receive(child, JSON.stringify(message));
  receive({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "turn", status: "completed" } },
  });
  receive({
    method: "turn/completed",
    params: { threadId: "thread", turn: { id: "turn", status: "failed" } },
  });
  await assert.rejects(runtime.waitForTurn("thread", "turn"), /uncertain/);
  bindTestTurn(runtime, "thread", "pending");
  const pending = runtime.waitForTurn("thread", "pending");
  receive({
    method: "turn/completed",
    params: { turn: { status: "completed" } },
  });
  assert.deepEqual(anomalies, [
    "Conflicting terminal status",
    "Terminal evidence is incomplete or conflicting",
    "Missing terminal identity or status",
  ]);
  // Without a terminal identity no waiting turn can settle, so the runtime fails.
  await assert.rejects(bounded(pending, 1000), /terminal evidence unavailable/);
});

test("failure evidence is exact-turn-bound and only classifies the retry allowlist", () => {
  const runtime = newTestRuntime();
  const child = {} as ChildProcessWithoutNullStreams;
  (runtime as unknown as { child: ChildProcessWithoutNullStreams }).child =
    child;
  const receive = (
    threadId: string,
    turnId: string,
    error: unknown,
    status = "failed",
  ) =>
    (
      runtime as unknown as {
        receive(child: ChildProcessWithoutNullStreams, line: string): void;
      }
    ).receive(
      child,
      JSON.stringify({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status, error } },
      }),
    );

  for (const turnId of [
    "overloaded",
    "rate-limit",
    "permanent",
    "other",
    "interrupted",
    "missing",
  ])
    bindTestTurn(runtime, "thread", turnId);

  receive("thread", "overloaded", { codexErrorInfo: "serverOverloaded" });
  receive("thread", "rate-limit", { codexErrorInfo: "rateLimitExceeded" });
  receive("thread", "permanent", { codexErrorInfo: "badRequest" });
  receive("thread", "other", { codexErrorInfo: "internalServerError" });
  receive(
    "thread",
    "interrupted",
    { codexErrorInfo: "serverOverloaded" },
    "interrupted",
  );
  receive("thread", "missing", null);

  const evidence = (threadId: string, turnId: string) =>
    (
      runtime as unknown as {
        failureEvidence(threadId: string, turnId: string): unknown;
      }
    ).failureEvidence(threadId, turnId);
  assert.deepEqual(evidence("thread", "overloaded"), {
    threadId: "thread",
    turnId: "overloaded",
    status: "failed",
    classification: "transient",
    reasonCode: "serverOverloaded",
    source: "harness",
    harnessRetries: null,
  });
  assert.equal(
    (evidence("thread", "rate-limit") as { classification: string })
      .classification,
    "transient",
  );
  assert.equal(
    (evidence("thread", "permanent") as { classification: string })
      .classification,
    "permanent",
  );
  assert.equal(
    (evidence("thread", "other") as { classification: string }).classification,
    "unknown",
  );
  assert.equal(
    (evidence("thread", "interrupted") as { classification: string })
      .classification,
    "unknown",
    "non-failed terminal labels cannot inherit transient retry classification",
  );
  assert.equal(
    (evidence("thread", "missing") as { classification: string })
      .classification,
    "unknown",
  );
  assert.equal(evidence("another-thread", "overloaded"), undefined);
});

test("a bound turn wait has no fixed deadline and still resolves on its terminal", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const runtime = newTestRuntime();
  bindTestTurn(runtime, "thread-long", "turn-long");
  const child = {} as ChildProcessWithoutNullStreams;
  const internal = runtime as unknown as {
    child: ChildProcessWithoutNullStreams;
    receive(child: ChildProcessWithoutNullStreams, line: string): void;
  };
  internal.child = child;

  let settled = false;
  const wait = runtime.waitForTurn("thread-long", "turn-long").then(
    (status) => {
      settled = true;
      return status;
    },
    (error: unknown) => {
      settled = true;
      throw error;
    },
  );
  mock.timers.tick(181_000);
  await Promise.resolve();
  assert.equal(settled, false);
  internal.receive(
    child,
    JSON.stringify({
      method: "turn/completed",
      params: {
        threadId: "thread-long",
        turn: { id: "turn-long", status: "completed" },
      },
    }),
  );
  assert.equal(await wait, "completed");
});

test("a throwing unexpected-request listener on a native path fails the runtime instead of escaping", async (t) => {
  const child = {} as ChildProcessWithoutNullStreams;
  const throwing = () => {
    const runtime = newTestRuntime();
    const internal = runtime as unknown as {
      child: ChildProcessWithoutNullStreams;
      receive(child: ChildProcessWithoutNullStreams, line: string): void;
      qualifyNativeRequest(threadId: string): Promise<void>;
      request(): Promise<unknown>;
      nativeTurns: Map<string, string>;
      nativeReadbacks: Map<string, unknown>;
    };
    internal.child = child;
    const failures: Error[] = [];
    runtime.onFailure((error) => failures.push(error));
    runtime.onUnexpectedRequest(() => {
      throw new Error("hold storage unavailable");
    });
    return { internal, failures };
  };
  const hold =
    /^Could not persist unexpected request hold: .*hold storage unavailable/;

  await t.test("notification path", () => {
    const { internal, failures } = throwing();
    internal.receive(
      child,
      JSON.stringify({
        method: "serverRequest/resolved",
        params: { threadId: "thread-n", requestId: "unmatched" },
      }),
    );
    assert.equal(failures.length, 1);
    assert.match(failures[0]?.message ?? "", hold);
  });

  await t.test("asynchronous qualification path", async () => {
    const { internal, failures } = throwing();
    internal.request = () => Promise.reject(new Error("resume refused"));
    internal.nativeTurns.set("thread-q", "turn-q");
    internal.nativeReadbacks.set("thread-q", {
      input: {
        threadId: "thread-q",
        turnId: "turn-q",
        itemId: "item-q",
        isBlocking: false,
        autoResolutionMs: null,
        questions: [
          {
            id: "q",
            header: "Place",
            question: "Where?",
            isOther: true,
            isSecret: false,
            options: [{ label: "Local", description: "Here" }],
          },
        ],
      },
      id: "request-q",
      child,
      digest: "digest",
      requested: false,
      responded: false,
      replays: 0,
      invalid: false,
    });
    await assert.doesNotReject(internal.qualifyNativeRequest("thread-q"));
    assert.equal(failures.length, 1);
    assert.match(failures[0]?.message ?? "", hold);
  });
});

test("a runtime failure rejects a pending turn wait", async () => {
  const runtime = newTestRuntime();
  bindTestTurn(runtime, "thread-lost", "turn-lost");
  const wait = runtime.waitForTurn("thread-lost", "turn-lost");
  (runtime as unknown as { fail(error: Error): void }).fail(
    new Error("Runtime lost"),
  );
  await assert.rejects(wait, /Runtime lost/);
});

test("error notifications do not settle an exact turn before its terminal", async () => {
  const runtime = newTestRuntime();
  bindTestTurn(runtime, "thread-completed", "turn-completed");
  bindTestTurn(runtime, "thread-failed", "turn-failed");
  const child = {} as ChildProcessWithoutNullStreams;
  const internal = runtime as unknown as {
    child: ChildProcessWithoutNullStreams;
    receive(child: ChildProcessWithoutNullStreams, line: string): void;
  };
  internal.child = child;
  const receive = (message: unknown) =>
    internal.receive(child, JSON.stringify(message));

  let completedSettled = false;
  const completed = runtime
    .waitForTurn("thread-completed", "turn-completed")
    .then((status) => {
      completedSettled = true;
      return status;
    });
  try {
    assert.doesNotThrow(() =>
      receive({
        method: "error",
        params: {
          error: {
            message: "Reconnecting...2/5",
            codexErrorInfo: {
              responseStreamDisconnected: { httpStatusCode: 403 },
            },
          },
          additionalDetails: "simulated provider response",
          willRetry: true,
          threadId: "thread-completed",
          turnId: "turn-completed",
        },
      }),
    );
    assert.doesNotThrow(() =>
      receive({
        method: "error",
        params: { error: { message: "malformed identity" }, willRetry: true },
      }),
    );
    receive({
      method: "turn/completed",
      params: {
        threadId: "unrelated-thread",
        turn: { id: "unrelated-turn", status: "completed" },
      },
    });
    await Promise.resolve();
    assert.equal(completedSettled, false);
    receive({
      method: "turn/completed",
      params: {
        threadId: "thread-completed",
        turn: { id: "turn-completed", status: "completed" },
      },
    });
    assert.equal(await completed, "completed");
  } finally {
    if (!completedSettled)
      receive({
        method: "turn/completed",
        params: {
          threadId: "thread-completed",
          turn: { id: "turn-completed", status: "completed" },
        },
      });
    await completed.catch(() => undefined);
  }

  let failedSettled = false;
  const failed = runtime
    .waitForTurn("thread-failed", "turn-failed")
    .then((status) => {
      failedSettled = true;
      return status;
    });
  try {
    assert.doesNotThrow(() =>
      receive({
        method: "error",
        params: {
          error: { message: "Reconnecting...1/5" },
          willRetry: true,
          threadId: "thread-failed",
          turnId: "turn-failed",
        },
      }),
    );
    await Promise.resolve();
    assert.equal(failedSettled, false);
    assert.equal(
      runtime.failureEvidence("thread-failed", "turn-failed"),
      undefined,
    );
    receive({
      method: "turn/completed",
      params: {
        threadId: "thread-failed",
        turn: {
          id: "turn-failed",
          status: "failed",
          error: { codexErrorInfo: "serverOverloaded" },
        },
      },
    });
    assert.equal(await failed, "failed");
    assert.equal(
      runtime.failureEvidence("thread-failed", "turn-failed")?.classification,
      "transient",
    );
  } finally {
    if (!failedSettled)
      receive({
        method: "turn/completed",
        params: {
          threadId: "thread-failed",
          turn: {
            id: "turn-failed",
            status: "failed",
            error: { codexErrorInfo: "serverOverloaded" },
          },
        },
      });
    await failed.catch(() => undefined);
  }
});

function bounded<T>(action: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Fake App Server RPC stalled")),
      milliseconds,
    );
    action.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function captureTwoTurns(
  rootPrefix: string,
  firstTurnId: string,
  secondTurnId: string,
  firstEvents: unknown[],
  secondEvents: unknown[],
): Promise<{
  firstStatus: "completed" | "failed";
  secondStatus: "completed" | "failed";
  captured: RuntimeConversationEvent[];
  activity: { threadId: string; turnId: string }[];
}> {
  const root = mkdtempSync(join(tmpdir(), rootPrefix));
  const executable = join(root, "fake-codex.mjs");
  const source = [
    `#!${process.execPath}`,
    "import { createInterface } from 'node:readline';",
    `const firstEvents = ${JSON.stringify(firstEvents)};`,
    `const secondEvents = ${JSON.stringify(secondEvents)};`,
    `const firstTurnId = ${JSON.stringify(firstTurnId)};`,
    `const secondTurnId = ${JSON.stringify(secondTurnId)};`,
    "let turnStarts = 0;",
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
    "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  else if (message.method === 'thread/start') write({ id: message.id, result: { thread: { id: 'thread-1' }, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } } });",
    "  else if (message.method === 'turn/start') {",
    "    const first = turnStarts++ === 0;",
    "    for (const event of first ? firstEvents : secondEvents) write(event);",
    "    const turnId = first ? firstTurnId : secondTurnId;",
    "    write({ id: message.id, result: { turn: { id: turnId } } });",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);

  const runtime = newTestRuntime(executable);
  const captured: RuntimeConversationEvent[] = [];
  const anomalies: unknown[] = [];
  let stage = "runtime-start";
  const activity: { threadId: string; turnId: string }[] = [];
  runtime.onConversationEvent?.((event) => captured.push(event));
  runtime.onTurnActivity?.((turn) => activity.push(turn));
  runtime.onTerminalAnomaly((anomaly) => anomalies.push(anomaly));
  try {
    await bounded(runtime.start(), 3000);
    stage = "thread-start";
    assert.equal(await bounded(runtime.startThread(root), 3000), "thread-1");
    stage = "first-turn-start";
    assert.equal(
      await bounded(runtime.startTurn("thread-1", root, "first"), 3000),
      firstTurnId,
    );
    stage = "first-turn-wait";
    const firstStatus = await bounded(
      runtime.waitForTurn("thread-1", firstTurnId),
      3000,
    );
    stage = "second-turn-start";
    assert.equal(
      await bounded(runtime.startTurn("thread-1", root, "second"), 3000),
      secondTurnId,
    );
    stage = "second-turn-wait";
    const secondStatus = await bounded(
      runtime.waitForTurn("thread-1", secondTurnId),
      3000,
    );
    return { firstStatus, secondStatus, captured, activity };
  } catch (error) {
    const records = runtimeFixtures.get(runtime)?.terminalRecords() ?? [];
    throw new Error(
      `conversation fixture failed at ${stage}; terminalRecords=${JSON.stringify(records)}; anomalies=${JSON.stringify(anomalies)}`,
      { cause: error },
    );
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

test("every raw turn message, output and reasoning deltas and server requests included, is turn activity", async () => {
  const delta = (method: string, turnId: string) => ({
    method,
    params: { threadId: "thread-1", turnId, itemId: "item-1", delta: "x" },
  });
  const result = await captureTwoTurns(
    "cab-codex-turn-activity-",
    "activity-turn-1",
    "activity-turn-2",
    [
      delta("item/commandExecution/outputDelta", "activity-turn-1"),
      delta("item/reasoning/textDelta", "activity-turn-1"),
      // A server request naming the turn is activity too, whatever cab answers.
      {
        id: 901,
        method: "mcpServer/elicitation/request",
        params: { threadId: "thread-1", turnId: "activity-turn-1" },
      },
      turnCompletedEvent("activity-turn-1"),
    ],
    [turnCompletedEvent("activity-turn-2")],
  );
  assert.equal(result.firstStatus, "completed");
  // The deltas are activity of their turn although no conversation event presents them.
  const first = result.activity.filter((a) => a.turnId === "activity-turn-1");
  assert.ok(first.length >= 4, JSON.stringify(result.activity));
  assert.ok(
    result.activity.every((a) => a.threadId === "thread-1"),
    JSON.stringify(result.activity),
  );
});

function itemStartedEvent(turnId: string, itemId: string) {
  return {
    method: "item/started",
    params: {
      threadId: "thread-1",
      turnId,
      item: { id: itemId, type: "agentMessage" },
    },
  };
}

function turnCompletedEvent(turnId: string) {
  return {
    method: "turn/completed",
    params: {
      threadId: "thread-1",
      turn: { id: turnId, status: "completed" },
    },
  };
}

test("conversation capture resumes after tracked and omitted turns terminate", async () => {
  const trackedTurnIds = Array.from({ length: 16 }, (_, index) =>
    index === 0 ? "first-bound-turn" : `tracked-turn-${index + 1}`,
  );
  const overflowTurnId = "overflow-turn-17";
  const overflowItemId = "omitted-overflow-item";
  const firstEvents = [
    ...trackedTurnIds.map((turnId, index) =>
      itemStartedEvent(turnId, `tracked-item-${index + 1}`),
    ),
    itemStartedEvent(overflowTurnId, overflowItemId),
    ...trackedTurnIds.map(turnCompletedEvent),
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: overflowTurnId,
        item: {
          id: overflowItemId,
          type: "agentMessage",
          text: "OVERFLOW_TEXT_MUST_STAY_OMITTED",
        },
      },
    },
    turnCompletedEvent(overflowTurnId),
  ];
  const freshTurnId = "fresh-turn-after-drain";
  const freshItemId = "fresh-item-after-drain";
  const secondEvents = [
    itemStartedEvent(freshTurnId, freshItemId),
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: freshTurnId,
        itemId: freshItemId,
        delta: "fresh",
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: freshTurnId,
        item: {
          id: freshItemId,
          type: "agentMessage",
          text: "FRESH_BOUND_TURN_COMPLETED",
        },
      },
    },
    turnCompletedEvent(freshTurnId),
  ];

  const result = await captureTwoTurns(
    "cab-codex-history-drain-",
    trackedTurnIds[0] ?? "missing-bound-turn",
    freshTurnId,
    firstEvents,
    secondEvents,
  );

  assert.equal(result.firstStatus, "completed");
  assert.equal(result.secondStatus, "completed");
  assert.deepEqual(
    result.captured.filter((event) => event.turnId === overflowTurnId),
    [
      {
        threadId: "thread-1",
        turnId: overflowTurnId,
        itemId: overflowItemId,
        kind: "omitted",
        reason: "active-turn-limit",
      },
    ],
  );
  assert.deepEqual(
    result.captured.filter((event) => event.turnId === freshTurnId),
    [
      {
        threadId: "thread-1",
        turnId: freshTurnId,
        itemId: freshItemId,
        kind: "started",
      },
      {
        threadId: "thread-1",
        turnId: freshTurnId,
        itemId: freshItemId,
        kind: "delta",
        bytes: 5,
      },
      {
        threadId: "thread-1",
        turnId: freshTurnId,
        itemId: freshItemId,
        kind: "completed",
        text: "FRESH_BOUND_TURN_COMPLETED",
      },
    ],
  );
  assert.equal(
    JSON.stringify(result.captured).includes("OVERFLOW_TEXT_MUST_STAY_OMITTED"),
    false,
  );
});

test("capture remains bounded and fails closed after overflow identity cap", async () => {
  const trackedTurnIds = Array.from({ length: 16 }, (_, index) =>
    index === 0 ? "first-bound-turn" : `tracked-turn-${index + 1}`,
  );
  const overflowTurnIds = Array.from(
    { length: 17 },
    (_, index) => `overflow-turn-${index + 17}`,
  );
  const firstEvents = [
    ...trackedTurnIds.map((turnId, index) =>
      itemStartedEvent(turnId, `tracked-item-${index + 1}`),
    ),
    ...overflowTurnIds.map((turnId, index) =>
      itemStartedEvent(turnId, `overflow-item-${index + 1}`),
    ),
    ...trackedTurnIds.map(turnCompletedEvent),
    ...overflowTurnIds.map(turnCompletedEvent),
  ];
  const freshTurnId = "fresh-turn-after-overflow-cap";
  const freshItemId = "fresh-item-after-overflow-cap";
  const secondEvents = [
    itemStartedEvent(freshTurnId, freshItemId),
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: freshTurnId,
        item: {
          id: freshItemId,
          type: "agentMessage",
          text: "MUST_REMAIN_FAIL_CLOSED",
        },
      },
    },
    turnCompletedEvent(freshTurnId),
  ];

  const result = await captureTwoTurns(
    "cab-codex-history-overflow-cap-",
    trackedTurnIds[0] ?? "missing-bound-turn",
    freshTurnId,
    firstEvents,
    secondEvents,
  );

  assert.equal(result.firstStatus, "completed");
  assert.equal(result.secondStatus, "completed");
  assert.equal(
    result.captured.filter(
      (event) =>
        event.kind === "omitted" && event.reason === "active-turn-limit",
    ).length,
    1,
  );
  assert.equal(
    result.captured.some((event) => event.turnId === freshTurnId),
    false,
  );
  assert.equal(
    JSON.stringify(result.captured).includes("MUST_REMAIN_FAIL_CLOSED"),
    false,
  );
});

test("App Server projects only complete bounded agent-message history", {
  timeout: 12000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-history-"));
  const executable = join(root, "fake-codex.mjs");
  const message = "The bounded answer.";
  const tooLong = "x".repeat(64 * 1024 + 1);
  const emptyDeltas = 5000;
  const fragmentDeltas = 4097;
  const events: unknown[] = [
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "message-1",
          type: "agentMessage",
          text: "",
          privateInstruction: "NEVER-EXPOSE-THIS",
        },
        workspacePath: "/private/workspace",
      },
    },
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "message-1",
        delta: "The bounded ",
        credential: "NEVER-EXPOSE-THIS",
      },
    },
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "message-1",
        delta: "answer.",
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "message-1",
          type: "agentMessage",
          text: message,
          phase: "final_answer",
          command: "NEVER-EXPOSE-THIS",
        },
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "message-1", type: "agentMessage", text: message },
      },
    },
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "empty-delta-1", type: "agentMessage" },
      },
    },
    ...Array.from({ length: emptyDeltas }, () => ({
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "empty-delta-1",
        delta: "",
      },
    })),
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "empty-delta-1", type: "agentMessage" },
      },
    },
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "fragmented-1", type: "agentMessage" },
      },
    },
    ...Array.from({ length: fragmentDeltas }, () => ({
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "fragmented-1",
        delta: "x",
      },
    })),
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "fragmented-1", type: "agentMessage" },
      },
    },
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "reasoning-1", type: "reasoning", text: "PRIVATE" },
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "tool-1", type: "commandExecution", command: "PRIVATE" },
      },
    },
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        delta: "UNBOUND-DELTA",
      },
    },
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        item: { id: "malformed-1", type: "agentMessage" },
      },
    },
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "large-1", type: "agentMessage" },
      },
    },
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "large-1",
        delta: tooLong,
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "large-1", type: "agentMessage", text: tooLong },
      },
    },
    {
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "unfinished-1", type: "agentMessage" },
      },
    },
    {
      method: "item/agentMessage/delta",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "unfinished-1",
        delta: "PARTIAL-MUST-NOT-ESCAPE",
      },
    },
    ...Array.from({ length: 65 }, (_, index) => ({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: `pending-${index}`, type: "agentMessage" },
      },
    })),
    {
      method: "account/updated",
      params: { token: "NEVER-EXPOSE-THIS" },
    },
    ...Array.from({ length: 17 }, (_, index) => ({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: `unbound-turn-${index + 2}`,
        item: { id: `unbound-item-${index}`, type: "agentMessage" },
      },
    })),
    {
      method: "item/started",
      params: {
        threadId: "t".repeat(257),
        turnId: "turn-1",
        item: { id: "too-long-identity", type: "agentMessage" },
      },
    },
  ];
  const source = [
    `#!${process.execPath}`,
    "import { createInterface } from 'node:readline';",
    `const events = ${JSON.stringify(events)};`,
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
    "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  else if (message.method === 'thread/start') write({ id: message.id, result: { thread: { id: 'thread-1' }, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } } });",
    "  else if (message.method === 'turn/start') {",
    "    for (const event of events) write(event);",
    "    write({ id: message.id, result: { turn: { id: 'turn-1' } } });",
    "    write({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const captured: RuntimeConversationEvent[] = [];
  let listenerFailures = 0;
  runtime.onConversationEvent?.((event) => {
    captured.push(event);
    if (event.kind === "omitted" && event.itemId === "large-1") {
      listenerFailures += 1;
      throw new Error("diagnostic history sink failed");
    }
  });
  try {
    await bounded(runtime.start(), 3000);
    assert.equal(await bounded(runtime.startThread(root), 3000), "thread-1");
    const turnId = await bounded(
      runtime.startTurn("thread-1", root, "test"),
      3000,
    );
    assert.equal(turnId, "turn-1");
    assert.equal(
      await bounded(runtime.waitForTurn("thread-1", turnId), 3000),
      "completed",
    );
    assert.deepEqual(captured[0], {
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "message-1",
      kind: "started",
    });
    assert.deepEqual(
      captured.find((event) => event.kind === "completed"),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "message-1",
        kind: "completed",
        text: message,
      },
    );
    const deltas = captured.filter((event) => event.kind === "delta");
    assert.equal(deltas.length, 3 + 4096);
    assert.equal(
      deltas.filter((event) => event.itemId === "empty-delta-1").length,
      0,
    );
    assert.equal(
      deltas.filter((event) => event.itemId === "fragmented-1").length,
      4096,
    );
    assert.equal(
      captured.filter((event) => event.kind === "started").length,
      83,
    );
    const omissions = captured.filter(
      (
        event,
      ): event is Extract<RuntimeConversationEvent, { kind: "omitted" }> =>
        event.kind === "omitted",
    );
    assert.equal(omissions.length, 69);
    assert.equal(
      captured.some(
        (event) =>
          event.kind === "completed" && event.itemId === "empty-delta-1",
      ),
      false,
    );
    assert.deepEqual(
      omissions.find((event) => event.itemId === "empty-delta-1"),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "empty-delta-1",
        kind: "omitted",
        reason: "missing-text",
      },
    );
    assert.deepEqual(
      omissions.find((event) => event.itemId === "fragmented-1"),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "fragmented-1",
        kind: "omitted",
        reason: "size-limit",
      },
    );
    assert.deepEqual(
      omissions.find((event) => event.itemId === "large-1"),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "large-1",
        kind: "omitted",
        reason: "size-limit",
      },
    );
    assert.deepEqual(
      omissions.find((event) => event.itemId === "unfinished-1"),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "unfinished-1",
        kind: "omitted",
        reason: "item-limit",
      },
    );
    assert.deepEqual(
      omissions.find((event) => event.itemId === "pending-63"),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "pending-63",
        kind: "omitted",
        reason: "item-limit",
      },
    );
    assert.equal(
      omissions.some((event) => event.itemId === "pending-64"),
      false,
    );
    assert.equal(
      omissions.filter((event) => event.reason === "active-turn-limit").length,
      1,
    );
    assert.deepEqual(
      omissions.find((event) => event.reason === "active-turn-limit"),
      {
        threadId: "thread-1",
        turnId: "unbound-turn-17",
        itemId: "unbound-item-15",
        kind: "omitted",
        reason: "active-turn-limit",
      },
    );
    assert.equal(listenerFailures, 1);
    assert.equal(JSON.stringify(captured).includes("NEVER-EXPOSE-THIS"), false);
    assert.equal(
      JSON.stringify(captured).includes("/private/workspace"),
      false,
    );
    assert.equal(
      JSON.stringify(captured).includes("PARTIAL-MUST-NOT-ESCAPE"),
      false,
    );
    assert.equal(JSON.stringify(captured).includes(tooLong), false);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("conversation projection bounds completed items and ignores post-terminal replay", {
  timeout: 12000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-history-bound-"));
  const executable = join(root, "fake-codex.mjs");
  const events: unknown[] = [
    ...Array.from({ length: 258 }, (_, index) => ({
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: `message-${index}`,
          type: "agentMessage",
          text: `message-${index}`,
          privateInstruction: "NEVER-EXPOSE-THIS",
        },
      },
    })),
    ...Array.from({ length: 17 }, (_, index) => ({
      method: "item/started",
      params: {
        threadId: "thread-1",
        turnId: `unbound-${index + 2}`,
        item: { id: `unbound-item-${index}`, type: "agentMessage" },
      },
    })),
    {
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: { id: "message-0", type: "agentMessage", text: "message-0" },
      },
    },
  ];
  const source = [
    `#!${process.execPath}`,
    "import { createInterface } from 'node:readline';",
    `const events = ${JSON.stringify(events)};`,
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
    "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  else if (message.method === 'thread/start') write({ id: message.id, result: { thread: { id: 'thread-1' }, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } } });",
    "  else if (message.method === 'turn/start') {",
    "    for (const event of events) write(event);",
    "    write({ id: message.id, result: { turn: { id: 'turn-1' } } });",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const captured: RuntimeConversationEvent[] = [];
  runtime.onConversationEvent?.((event) => captured.push(event));
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turnId = await bounded(
      runtime.startTurn("thread-1", root, "test"),
      3000,
    );
    assert.equal(turnId, "turn-1");
    assert.equal(
      await bounded(runtime.waitForTurn("thread-1", turnId), 3000),
      "completed",
    );
    assert.equal(
      captured.filter((event) => event.kind === "completed").length,
      256,
    );
    assert.equal(
      captured.filter(
        (event) => event.kind === "completed" && event.itemId === "message-0",
      ).length,
      1,
    );
    assert.deepEqual(
      captured.find(
        (event) => event.kind === "omitted" && event.itemId === "message-256",
      ),
      {
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "message-256",
        kind: "omitted",
        reason: "item-limit",
      },
    );
    assert.equal(
      captured.filter(
        (event) =>
          event.kind === "omitted" && event.reason === "active-turn-limit",
      ).length,
      1,
    );
    assert.equal(JSON.stringify(captured).includes("NEVER-EXPOSE-THIS"), false);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("turn/plan/updated feeds plan events for the live turn only", {
  timeout: 12000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-plan-"));
  const executable = join(root, "fake-codex.mjs");
  const update = (plan: unknown) => ({
    method: "turn/plan/updated",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      explanation: "PLAN_EXPLANATION_CANARY",
      plan,
    },
  });
  const events: unknown[] = [
    update([
      { step: "Read the files", status: "inProgress" },
      { step: "Write the summary", status: "pending" },
    ]),
    update([
      { step: "Read the files", status: "completed" },
      { step: "Write the summary", status: "inProgress" },
    ]),
    update([{ step: "Bad status", status: "in_progress" }]),
    {
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    },
    update([{ step: "After the terminal", status: "completed" }]),
  ];
  const source = [
    `#!${process.execPath}`,
    "import { createInterface } from 'node:readline';",
    `const events = ${JSON.stringify(events)};`,
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
    "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  else if (message.method === 'thread/start') write({ id: message.id, result: { thread: { id: 'thread-1' }, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } } });",
    "  else if (message.method === 'turn/start') {",
    "    write({ id: message.id, result: { turn: { id: 'turn-1' } } });",
    "    for (const event of events) write(event);",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const captured: RuntimeConversationEvent[] = [];
  const diagnostics: unknown[] = [];
  runtime.onConversationEvent?.((event) => captured.push(event));
  runtime.onDiagnosticEvent?.((event) => diagnostics.push(event));
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turnId = await bounded(
      runtime.startTurn("thread-1", root, "test"),
      3000,
    );
    assert.equal(
      await bounded(runtime.waitForTurn("thread-1", turnId), 3000),
      "completed",
    );
    assert.deepEqual(captured, [
      {
        threadId: "thread-1",
        turnId: "turn-1",
        kind: "plan",
        plan: {
          steps: [
            { text: "Read the files", status: "in-progress" },
            { text: "Write the summary", status: "pending" },
          ],
          omittedStepCount: 0,
          done: 0,
          total: 2,
        },
      },
      {
        threadId: "thread-1",
        turnId: "turn-1",
        kind: "plan",
        plan: {
          steps: [
            { text: "Read the files", status: "done" },
            { text: "Write the summary", status: "in-progress" },
          ],
          omittedStepCount: 0,
          done: 1,
          total: 2,
        },
      },
    ]);
    assert.doesNotMatch(
      JSON.stringify(diagnostics),
      /Read the files|PLAN_EXPLANATION_CANARY/,
    );
    assert.doesNotMatch(JSON.stringify(captured), /PLAN_EXPLANATION_CANARY/);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("large discarded stderr cannot stall App Server initialization or RPC", {
  timeout: 12000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-pipe-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { createInterface } from "node:readline";
const lines = createInterface({input: process.stdin});
for await (const line of lines) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  // More than a typical OS pipe can buffer. Reply only after stderr drains.
  process.stderr.write(Buffer.alloc(2 * 1024 * 1024, 88), () => {
    let result = {};
    if (message.method === "account/read") result = {account: {type: "chatgpt"}};
    if (message.method === "mcpServerStatus/list") result = {data: [], nextCursor: null};
    if (message.method === "config/read") result = {config: {approval_policy: "never", sandbox_mode: "workspace-write"}};
    if (message.method === "thread/start") result = {thread: {id: "thread-1"}, approvalPolicy: "never", sandbox: {type: "workspaceWrite"}};
    if (message.method === "turn/start") result = {turn: {id: "turn-1"}};
    process.stdout.write(JSON.stringify({id: message.id, result}) + "\n");
    if (message.method === "turn/start") process.stdout.write(JSON.stringify({method: "turn/completed", params: {threadId: "thread-1", turn: {id: "turn-1", status: "completed"}}}) + "\n");
  });
}
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const started = runtime.start();
  try {
    await bounded(started, 5000);
    assert.equal(await bounded(runtime.startThread(root), 5000), "thread-1");
    assert.equal(
      await bounded(runtime.startTurn("thread-1", root, "test"), 5000),
      "turn-1",
    );
    assert.equal(
      await bounded(runtime.waitForTurn("thread-1", "turn-1"), 5000),
      "completed",
    );
  } finally {
    await runtime.stop();
    await Promise.allSettled([started]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("turn interrupt uses the bound App Server identities and validates its response", {
  timeout: 7000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-interrupt-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({input: process.stdin})) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  if (message.method === "account/read") {
    process.stdout.write(JSON.stringify({id: message.id, result: {account: {type: "chatgpt"}}}) + "\n");
    continue;
  }
  if (message.method === "config/read") {
    process.stdout.write(JSON.stringify({id: message.id, result: {config: {approval_policy: "never", sandbox_mode: "workspace-write"}}}) + "\n");
    continue;
  }
  if (message.method === "turn/interrupt" && (message.params.threadId !== "thread-7" || message.params.turnId !== "turn-9")) {
    process.stdout.write(JSON.stringify({id: message.id, error: {message: "Unexpected interrupt identity"}}) + "\n");
    continue;
  }
  process.stdout.write(JSON.stringify({id: message.id, result: {}}) + "\n");
}
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  try {
    await bounded(runtime.start(), 3000);
    await bounded(
      (
        runtime as unknown as {
          interruptTurn(threadId: string, turnId: string): Promise<void>;
        }
      ).interruptTurn("thread-7", "turn-9"),
      3000,
    );
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stdin closure during initialization rejects promptly", {
  timeout: 7000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-init-pipe-"));
  const executable = join(root, "fake-codex.sh");
  writeFileSync(
    executable,
    `#!/bin/sh
IFS= read -r request
exec 0<&-
printf '{"id":1,"result":{}}\\n'
exec sleep 10
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  try {
    await assert.rejects(
      bounded(runtime.start(), 3000),
      /stdin closed|EPIPE|Runtime stopped/,
    );
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("late events from a stopped child cannot fail a restarted runtime", {
  // Two 3s starts, a 3s stop, a 3s thread RPC and a 1s rejection wait,
  // plus shutdown/fixture cleanup, must fit inside the enclosing deadline.
  timeout: 20000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-restart-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  console.log("restart-test-fixture");
  process.exit(0);
}
process.on("SIGTERM", () => {});
for await (const line of createInterface({input: process.stdin})) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  let result = {};
  if (message.method === "account/read") result = {account: {type: "chatgpt"}};
  if (message.method === "mcpServerStatus/list") result = {data: [], nextCursor: null};
  if (message.method === "config/read") result = {config: {approval_policy: "never", sandbox_mode: "workspace-write"}};
  if (message.method === "thread/start") result = {thread: {id: "new-thread"}, approvalPolicy: "never", sandbox: {type: "workspaceWrite"}};
  process.stdout.write(JSON.stringify({id: message.id, result}) + "\n");
}
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const processRef = runtime as unknown as {
    child?: ChildProcessWithoutNullStreams;
  };
  let stopping: Promise<void> | undefined;
  try {
    await bounded(runtime.start(), 3000);
    const old = processRef.child;
    assert.ok(old);
    stopping = runtime.stop();
    await bounded(runtime.start(), 3000);
    old.stdout.emit("data", Buffer.from("invalid old message\n"));
    old.kill("SIGKILL");
    await bounded(stopping, 3000);
    old.stdin.emit("error", new Error("late old stdin error"));
    assert.equal(await bounded(runtime.startThread(root), 3000), "new-thread");
    const pending = runtime.startThread(root);
    const current = processRef.child;
    assert.ok(current);
    current.stdin.emit("close");
    await assert.rejects(bounded(pending, 1000), /stdin closed/);
  } finally {
    processRef.child?.kill("SIGKILL");
    await runtime.stop();
    if (stopping) await Promise.allSettled([stopping]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("stdout closure while the App Server lives fails a pending turn wait", {
  timeout: 7000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-stdout-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({input: process.stdin})) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  let result = {};
  if (message.method === "account/read") result = {account: {type: "chatgpt"}};
  if (message.method === "mcpServerStatus/list") result = {data: [], nextCursor: null};
  if (message.method === "config/read") result = {config: {approval_policy: "never", sandbox_mode: "workspace-write"}};
  process.stdout.write(JSON.stringify({id: message.id, result}) + "\n");
}
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  try {
    await bounded(runtime.start(), 3000);
    const child = (
      runtime as unknown as { child?: ChildProcessWithoutNullStreams }
    ).child;
    assert.ok(child);
    bindTestTurn(runtime, "thread-1", "turn-1");
    const waiting = runtime.waitForTurn("thread-1", "turn-1");
    child.stdout.emit("close");
    await assert.rejects(bounded(waiting, 1000), /stdout closed/);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an App Server stdout line over the byte cap fails the runtime", {
  timeout: 7000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-line-cap-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({input: process.stdin})) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  let result = {};
  if (message.method === "account/read") result = {account: {type: "chatgpt"}};
  if (message.method === "mcpServerStatus/list") result = {data: [], nextCursor: null};
  if (message.method === "config/read") result = {config: {approval_policy: "never", sandbox_mode: "workspace-write"}};
  process.stdout.write(JSON.stringify({id: message.id, result}) + "\n");
}
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  try {
    await bounded(runtime.start(), 3000);
    const child = (
      runtime as unknown as { child?: ChildProcessWithoutNullStreams }
    ).child;
    assert.ok(child);
    bindTestTurn(runtime, "thread-1", "turn-1");
    const waiting = runtime.waitForTurn("thread-1", "turn-1");
    // Neither chunk alone exceeds the cap, so this proves the bound is cumulative.
    const half = Buffer.alloc(maxAppServerLineBytes / 2 + 1, 0x20);
    child.stdout.emit("data", half);
    child.stdout.emit("data", half);
    await assert.rejects(bounded(waiting, 1000), /stdout line exceeds/);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("child exit notifies failure listeners exactly once", {
  timeout: 7000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-exit-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    String.raw`#!/usr/bin/env node
import { createInterface } from "node:readline";
for await (const line of createInterface({input: process.stdin})) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  let result = {};
  if (message.method === "account/read") result = {account: {type: "chatgpt"}};
  if (message.method === "mcpServerStatus/list") result = {data: [], nextCursor: null};
  if (message.method === "config/read") result = {config: {approval_policy: "never", sandbox_mode: "workspace-write"}};
  process.stdout.write(JSON.stringify({id: message.id, result}) + "\n");
}
`,
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const processRef = runtime as unknown as {
    child?: ChildProcessWithoutNullStreams;
  };
  const failures: Error[] = [];
  runtime.onFailure((error) => failures.push(error));
  try {
    await bounded(runtime.start(), 3000);
    assert.deepEqual(failures, []);
    processRef.child?.kill("SIGKILL");
    await bounded(
      new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (failures.length > 0) {
            clearInterval(poll);
            resolve();
          }
        }, 5);
      }),
      3000,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(failures.length, 1);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("dynamic tool registration is passed to thread/start", async () => {
  const runtime = newTestRuntime();
  const request = runtime as unknown as {
    request(method: string, params: unknown): Promise<unknown>;
    startThread(workspace: string, tools: unknown[]): Promise<string>;
  };
  let observed: unknown;
  request.request = async (method, params) => {
    if (method === "mcpServerStatus/list")
      return { data: [], nextCursor: null };
    assert.equal(method, "thread/start");
    observed = params;
    return {
      thread: { id: "thread-1" },
      approvalPolicy: "never",
      sandbox: { type: "workspaceWrite" },
    };
  };
  const tools = [
    {
      type: "function",
      name: "test_tool",
      description: "A test-only dynamic tool.",
      inputSchema: { type: "object", properties: {} },
    },
  ];
  assert.equal(await request.startThread("/tmp/workspace", tools), "thread-1");
  assert.deepEqual(observed, {
    cwd: "/tmp/workspace",
    approvalPolicy: "never",
    sandbox: "workspace-write",
    ephemeral: false,
    dynamicTools: tools,
  });
});

test("App Server dynamic callbacks use the registered function and server identity", {
  timeout: 7000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-tool-call-"));
  const executable = join(root, "fake-codex.mjs");
  const reportPath = join(root, "report.json");
  const source = [
    `#!${process.execPath}`,
    "import { createInterface } from 'node:readline';",
    "import { writeFile } from 'node:fs/promises';",
    `const reportPath = ${JSON.stringify(reportPath)};`,
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  if (message.method === 'initialize') {",
    "    if (message.params.capabilities?.experimentalApi !== true) {",
    "      write({ id: message.id, error: { message: 'experimental API missing' } });",
    "    } else write({ id: message.id, result: {} });",
    "  } else if (message.method === 'mcpServerStatus/list') {",
    "    write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  } else if (message.method === 'account/read') {",
    "    write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  } else if (message.method === 'config/read') {",
    "    write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  } else if (message.method === 'thread/start') {",
    "    const tool = message.params.dynamicTools?.find((item) => item.name === 'test_tool');",
    "    if (!tool) { write({ id: message.id, error: { message: 'tool missing' } }); continue; }",
    "    await writeFile(reportPath, JSON.stringify({ experimentalApi: true, tool }));",
    "    write({ id: message.id, result: { thread: { id: 'thread-1' }, approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } } });",
    "    write({ id: 700, method: 'item/tool/call', params: { threadId: 'thread-1', turnId: 'turn-1', callId: 'call-1', tool: 'test_tool', arguments: { value: 'payload' } } });",
    "  } else if (message.id === 700) {",
    "    const accepted = message.result?.success === true && message.result?.contentItems?.[0]?.text === 'accepted';",
    "    await writeFile(reportPath, JSON.stringify({ ...(JSON.parse(await (await import('node:fs/promises')).readFile(reportPath, 'utf8'))), response: message.result }));",
    "    write({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: accepted ? 'completed' : 'failed' } } });",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const calls: unknown[] = [];
  runtime.onToolCall?.(async (call) => {
    calls.push(call);
    return { text: "accepted", success: true };
  });
  const tools = [
    {
      type: "function" as const,
      name: "test_tool",
      description: "A test-only dynamic tool.",
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    },
  ];
  try {
    await bounded(runtime.start(), 3000);
    const threadId = await bounded(runtime.startThread(root, tools), 3000);
    const turnId = await bounded(
      (async () => {
        for (let i = 0; i < 100; i++) {
          if (calls.length > 0) return "turn-1";
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("dynamic tool callback was not dispatched");
      })(),
      2000,
    );
    assert.equal(threadId, "thread-1");
    bindTestTurn(runtime, threadId, turnId);
    assert.equal(
      await bounded(runtime.waitForTurn(threadId, turnId), 2000),
      "completed",
    );
    assert.deepEqual(calls, [
      {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        tool: "test_tool",
        arguments: { value: "payload" },
      },
    ]);
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
      experimentalApi: boolean;
      tool: unknown;
      response: unknown;
    };
    assert.equal(report.experimentalApi, true);
    assert.deepEqual(report.tool, tools[0]);
    assert.deepEqual(report.response, {
      contentItems: [{ type: "inputText", text: "accepted" }],
      success: true,
    });
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("unregistered and malformed callbacks fail closed while approvals stay denied", async () => {
  const runtime = newTestRuntime();
  const child = {
    exitCode: null,
    signalCode: null,
    kill() {},
  } as unknown as ChildProcessWithoutNullStreams;
  const internal = runtime as unknown as {
    child?: ChildProcessWithoutNullStreams;
    send(line: string): Promise<void>;
    receive(child: ChildProcessWithoutNullStreams, line: string): void;
    threadSnapshots: Map<string, { tools?: readonly { name: string }[] }>;
  };
  internal.child = child;
  internal.threadSnapshots.set("thread-1", {
    tools: [{ name: "test_tool" }],
  });
  const responses: unknown[] = [];
  const unexpected: unknown[] = [];
  internal.send = async (line) => {
    responses.push(JSON.parse(line));
  };
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onToolCall?.(async () => ({ text: "should not run", success: true }));
  internal.receive(
    child,
    JSON.stringify({
      id: 1,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "unknown",
        tool: "unregistered",
        arguments: {},
      },
    }),
  );
  internal.receive(
    child,
    JSON.stringify({
      id: 2,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        tool: "test_tool",
        arguments: [],
      },
    }),
  );
  internal.receive(
    child,
    JSON.stringify({
      id: 3,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "thread-1", turnId: "turn-1" },
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unexpected.length, 3);
  assert.deepEqual(responses, [
    {
      id: 1,
      result: {
        contentItems: [{ type: "inputText", text: "not authorized" }],
        success: false,
      },
    },
    {
      id: 2,
      result: {
        contentItems: [{ type: "inputText", text: "not authorized" }],
        success: false,
      },
    },
    { id: 3, result: { decision: "cancel" } },
  ]);
});

test("handler rejection is bounded and response-pipe failure fails the runtime", async () => {
  const runtime = newTestRuntime();
  let kills = 0;
  const child = {
    exitCode: null,
    signalCode: null,
    kill() {
      kills++;
    },
  } as unknown as ChildProcessWithoutNullStreams;
  const internal = runtime as unknown as {
    child?: ChildProcessWithoutNullStreams;
    send(line: string): Promise<void>;
    receive(child: ChildProcessWithoutNullStreams, line: string): void;
    threadSnapshots: Map<string, { tools?: readonly { name: string }[] }>;
  };
  internal.child = child;
  internal.threadSnapshots.set("thread-1", {
    tools: [{ name: "test_tool" }],
  });
  const responses: unknown[] = [];
  internal.send = async (line) => {
    responses.push(JSON.parse(line));
  };
  runtime.onToolCall?.(async () => {
    throw new Error("private implementation detail");
  });
  internal.receive(
    child,
    JSON.stringify({
      id: 4,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-4",
        tool: "test_tool",
        arguments: {},
      },
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(responses, [
    {
      id: 4,
      result: {
        contentItems: [{ type: "inputText", text: "request failed" }],
        success: false,
      },
    },
  ]);

  internal.send = async () => {
    throw new Error("response pipe failed");
  };
  internal.receive(
    child,
    JSON.stringify({
      id: 5,
      method: "item/tool/call",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-5",
        tool: "test_tool",
        arguments: {},
      },
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(kills, 1);
});

import { deliveryRuntimeEnvironment } from "../../src/standalone/delivery.js";
test("delivery spawn snapshot excludes configured key and exact-value aliases while retaining login environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-delivery-spawn-")),
    executable = join(root, "codex.mjs"),
    report = join(root, "report.json");
  writeFileSync(
    executable,
    `#!${process.execPath}\nimport{createInterface}from'node:readline';import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(report)},JSON.stringify({keyAbsent:process.env.CAB_S07A_DELIVERY_SENTINEL===undefined,aliasAbsent:process.env.S07A_ALIAS===undefined,pathPresent:Boolean(process.env.PATH),homePresent:Boolean(process.env.HOME)}));for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);if(m.id!==undefined){let result={};if(m.method==='account/read')result={account:{type:'chatgpt'}};if(m.method==='config/read')result={config:{approval_policy:'never',sandbox_mode:'workspace-write'}};process.stdout.write(JSON.stringify({id:m.id,result})+'\\n');}}`,
  );
  chmodSync(executable, 0o700);
  const environment = {
    ...process.env,
    CAB_S07A_DELIVERY_SENTINEL: "S07A_NON_SECRET_TEST_MARKER",
    S07A_ALIAS: "S07A_NON_SECRET_TEST_MARKER",
  };
  const runtime = newTestRuntime(executable, {
    spawnEnvironment: () =>
      deliveryRuntimeEnvironment(environment, [
        {
          version: 2,
          credentialRef: "env:CAB_S07A_DELIVERY_SENTINEL",
          grants: [],
        },
      ]),
  });
  try {
    await runtime.start();
    assert.deepEqual(JSON.parse(readFileSync(report, "utf8")), {
      keyAbsent: true,
      aliasAbsent: true,
      pathPresent: true,
      homePresent: true,
    });
    assert.equal(
      environment.CAB_S07A_DELIVERY_SENTINEL,
      "S07A_NON_SECRET_TEST_MARKER",
    );
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("qualified native runtime waits for one exact reply and confirms only its ordered receipt", async () => {
  const runtime = newTestRuntime(
    join(
      process.cwd(),
      "test/execution/native-input-qualification/native-runtime-fixture.mjs",
    ),
    {
      qualifiedExecutableHash: createHash("sha256")
        .update(
          readFileSync(
            join(
              process.cwd(),
              "test/execution/native-input-qualification/native-runtime-fixture.mjs",
            ),
          ),
        )
        .digest("hex"),
    },
  );
  const received: import("../../src/standalone/native-input.js").RuntimeUserInputRequest[] =
    [];
  const outcomes: import("../../src/standalone/native-input.js").RuntimeUserInputOutcome[] =
    [];
  let notify!: () => void;
  const waiting = new Promise<void>((resolve) => {
    notify = resolve;
  });
  runtime.onUserInputRequest((request) => {
    received.push(request);
    notify();
  });
  runtime.onUserInputOutcome((outcome) => outcomes.push(outcome));
  await runtime.start();
  try {
    const threadId = await runtime.startThread(process.cwd());
    const turnId = await runtime.startTurn(threadId, process.cwd(), "fixture");
    await waiting;
    assert.equal(outcomes.length, 0);
    const request = received[0];
    assert.ok(request);
    const identity = request.identity;
    await assert.rejects(
      runtime.replyUserInput(
        { ...identity, requestId: 1 },
        { answers: { q: { answers: ["Local"] } } },
        () => ({
          replyIntentId: "intent",
          answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
        }),
      ),
    );
    await runtime.replyUserInput(
      identity,
      { answers: { q: { answers: ["Local"] } } },
      () => ({
        replyIntentId: "intent",
        answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
      }),
    );
    assert.equal(await runtime.waitForTurn(threadId, turnId), "completed");
    assert.equal(outcomes.filter((o) => o.outcome === "confirmed").length, 1);
    const receiptOrder = outcomes.find(
      (o) => o.outcome === "confirmed",
    )?.orderedReceipt;
    assert.ok(receiptOrder?.stdinSucceeded && receiptOrder.matchingResolution);
    assert.ok(receiptOrder.writeInitiated < receiptOrder.stdinSucceeded);
    assert.ok(receiptOrder.writeInitiated < receiptOrder.matchingResolution);
    await assert.rejects(
      runtime.replyUserInput(
        identity,
        { answers: { q: { answers: ["Local"] } } },
        () => ({
          replyIntentId: "intent",
          answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
        }),
      ),
    );
  } finally {
    await runtime.stop();
  }
});
async function nativeTransport(mode: string) {
  const executable = join(
    process.cwd(),
    "test/execution/native-input-qualification/native-runtime-fixture.mjs",
  );
  let processInstance = 0;
  const runtime = newTestRuntime(executable, {
    qualifiedExecutableHash: createHash("sha256")
      .update(readFileSync(executable))
      .digest("hex"),
    spawnEnvironment: () => {
      return {
        ...process.env,
        CAB_UI01_NATIVE_TRANSPORT_FIXTURE: mode,
        CAB_UI01_NATIVE_TRANSPORT_INSTANCE: String(processInstance),
      };
    },
  });
  const startRuntime = runtime.start.bind(runtime);
  runtime.start = async () => {
    processInstance++;
    await startRuntime();
  };
  let call!: import("../../src/standalone/native-input.js").RuntimeUserInputRequest;
  let requestCallbacks = 0;
  let replyAttempts = 0;
  let terminalEvents = 0;
  let terminalEventData: unknown;
  let resolve!: () => void;
  const received = new Promise<void>((done) => {
    resolve = done;
  });
  const outcomes: import("../../src/standalone/native-input.js").RuntimeUserInputOutcome[] =
    [];
  const anomalies: string[] = [];
  runtime.onUserInputRequest((request) => {
    call = request;
    requestCallbacks++;
    resolve();
  });
  runtime.onUserInputOutcome((outcome) => outcomes.push(outcome));
  const unexpected: import("../../src/standalone/codex.js").UnexpectedRequest[] =
    [];
  runtime.onUnexpectedRequest((request) => {
    anomalies.push(request.method);
    unexpected.push(request);
  });
  const terminalAnomalies: string[] = [];
  runtime.onTerminalAnomaly((anomaly) =>
    terminalAnomalies.push(anomaly.reason),
  );
  const fixture = runtimeFixtures.get(runtime);
  if (!fixture) throw new Error("Runtime test safety fixture unavailable");
  let threadId: string;
  try {
    await runtime.start();
    threadId = await runtime.startThread(process.cwd());
    await runtime.startTurn(threadId, process.cwd(), "fixture");
    await nativeDeadline("native request callback", received, () => ({
      mode,
      requestCallbacks,
      anomalies,
      outcomes,
    }));
  } catch (error) {
    try {
      await runtime.stop();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Native transport setup and cleanup failed",
      );
    }
    throw error;
  }
  const internal = runtime as unknown as {
    events: { on(event: string, listener: (data: unknown) => void): void };
  };
  internal.events.on("turn/completed", (data) => {
    terminalEvents++;
    terminalEventData = data;
  });
  return {
    runtime,
    call,
    outcomes,
    anomalies,
    unexpected,
    get requestCallbacks() {
      return requestCallbacks;
    },
    get replyAttempts() {
      return replyAttempts;
    },
    get terminalEvents() {
      return terminalEvents;
    },
    get terminalEventData() {
      return terminalEventData;
    },
    get terminalRecords() {
      return fixture.terminalRecords();
    },
    terminalEvidence: () => {
      const generation = runtime.currentUserInputGeneration();
      if (!generation) return "runtime generation missing";
      try {
        return fixture.safetyPort.terminal(
          threadId,
          call.identity.turnId,
          generation,
        );
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
    terminalAnomalies,
    fixtureStoragePath: fixture.fixture.storagePath,
    safetyPortMatchesFixtureTerminal:
      fixture.safetyPort.terminal === fixture.fixture.safety.terminal,
    reply: () => {
      replyAttempts++;
      return runtime.replyUserInput(
        call.identity,
        { answers: { q: { answers: ["Local"] } } },
        () => ({
          replyIntentId: "intent",
          answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
        }),
      );
    },
  };
}
async function nativeUntil(
  predicate: () => boolean,
  diagnostics: () => unknown = () => undefined,
) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error(
        `Native receipt deadline: ${JSON.stringify(diagnostics())}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
async function nativeDeadline<T>(
  label: string,
  action: Promise<T>,
  diagnostics: () => unknown,
  timeoutMs = 2000,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      action,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`${label} deadline: ${JSON.stringify(diagnostics())}`),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
test("native transport setup timeout reports anomalies and stops its child", {
  timeout: 7000,
}, async (t) => {
  const stop = CodexRuntime.prototype.stop;
  let child: ChildProcessWithoutNullStreams | undefined;
  t.mock.method(
    CodexRuntime.prototype,
    "stop",
    async function (this: CodexRuntime) {
      child = (this as unknown as { child?: ChildProcessWithoutNullStreams })
        .child;
      await stop.call(this);
    },
  );
  await assert.rejects(
    nativeTransport("plan"),
    /native request callback deadline: .*"mode":"plan".*"requestCallbacks":0.*unqualified-native-input/,
  );
  assert.ok(child, "Setup cleanup must stop the fixture it started");
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});
test("native early resolution makes an unanswered endpoint unavailable with zero reply effects", async () => {
  const f = await nativeTransport("early-resolution");
  try {
    // Qualification must finish before resolution, even if the parent is delayed.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(f.outcomes.length, 0);
    const child = (
      f.runtime as unknown as { child: ChildProcessWithoutNullStreams }
    ).child;
    child.stdin.write(
      `${JSON.stringify({ method: "fixture/resolve-native" })}\n`,
    );
    await nativeUntil(
      () => f.outcomes.length > 0,
      () => ({ anomalies: f.anomalies, outcomes: f.outcomes }),
    );
    assert.equal(f.outcomes[0]?.outcome, "unavailable");
    let gate = 0;
    await assert.rejects(
      f.runtime.replyUserInput(
        f.call.identity,
        { answers: { q: { answers: ["Local"] } } },
        () => {
          gate++;
          return {
            replyIntentId: "intent",
            answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
          };
        },
      ),
    );
    assert.equal(gate, 0);
  } finally {
    await f.runtime.stop();
  }
});
test("native stdin success without resolution remains unconfirmed", async () => {
  const f = await nativeTransport("no-resolution");
  try {
    await f.reply();
    assert.deepEqual(
      f.outcomes.map((o) => o.outcome),
      ["sent-unconfirmed"],
    );
    f.runtime.cancelUserInput(f.call.identity, "Stop");
    assert.deepEqual(
      f.outcomes.map((o) => o.outcome),
      ["sent-unconfirmed", "uncertain"],
    );
  } finally {
    await f.runtime.stop();
  }
});
for (const mode of [
  "buffered",
  "write-error",
  "cancelled",
  "resolved-cancelled",
  "wrong-thread",
  "wrong-type",
] as const)
  test(`native ordered receipt ${mode} does not confirm before all required evidence`, async () => {
    const f = await nativeTransport(mode);
    let callback: ((error: Error | null) => void) | undefined;
    let writeComplete = false;
    const child = (
      f.runtime as unknown as { child: ChildProcessWithoutNullStreams }
    ).child;
    const original = child.stdin.write.bind(child.stdin);
    try {
      child.stdin.write = ((
        line: string,
        done: (error: Error | null) => void,
      ) =>
        original(line, (error) => {
          writeComplete = true;
          callback = done;
          if (error) done(error);
        })) as typeof child.stdin.write;
      const sent = f.reply();
      sent.catch(() => {});
      await nativeUntil(() => writeComplete);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const fixture = runtimeFixtures.get(f.runtime)?.fixture;
      assert.ok(fixture, "Runtime test safety fixture unavailable");
      const persistedBeforeAck = fixture.coordination.runtimeQuestionByEndpoint(
        f.call.identity,
      );
      assert.equal(persistedBeforeAck?.deliveryState, "sending");
      assert.ok(persistedBeforeAck?.replyIntentId);
      assert.equal(
        f.outcomes.filter((o) => o.outcome === "confirmed").length,
        0,
      );
      if (mode === "cancelled")
        f.runtime.cancelUserInput(
          f.call.identity,
          "Stop before acknowledgement",
        );
      if (mode === "resolved-cancelled")
        f.runtime.cancelUserInput(
          f.call.identity,
          "Stop after acknowledgement before write callback",
        );
      assert.ok(callback);
      callback(
        mode === "write-error"
          ? new Error("fixture write callback error")
          : null,
      );
      if (mode === "write-error" || mode === "cancelled")
        await assert.rejects(sent);
      else await sent;
      const persistedAfterAck = fixture.coordination.runtimeQuestionByEndpoint(
        f.call.identity,
      );
      assert.equal(
        persistedAfterAck?.replyIntentId,
        persistedBeforeAck.replyIntentId,
      );
      if (mode === "buffered" || mode === "resolved-cancelled") {
        assert.deepEqual(
          f.outcomes.map((o) => o.outcome),
          ["confirmed"],
        );
        assert.equal(persistedAfterAck?.deliveryState, "confirmed");
        const receiptOrder = f.outcomes[0]?.orderedReceipt;
        assert.ok(
          receiptOrder?.stdinSucceeded && receiptOrder.matchingResolution,
        );
        assert.ok(
          receiptOrder.writeInitiated < receiptOrder.matchingResolution,
        );
        assert.ok(
          receiptOrder.matchingResolution < receiptOrder.stdinSucceeded,
        );
        if (mode === "buffered")
          f.runtime.cancelUserInput(f.call.identity, "Stop after confirmation");
        assert.equal(f.outcomes.length, 1);
      } else if (mode === "write-error" || mode === "cancelled") {
        assert.equal(f.outcomes.at(-1)?.outcome, "uncertain");
        assert.equal(persistedAfterAck?.deliveryState, "uncertain");
      } else {
        assert.deepEqual(
          f.outcomes.map((o) => o.outcome),
          ["sent-unconfirmed"],
        );
        await nativeUntil(() =>
          f.anomalies.includes("unmatched-native-resolution"),
        );
        assert.ok(f.anomalies.includes("unmatched-native-resolution"));
      }
    } finally {
      child.stdin.write = original;
      await f.runtime.stop();
    }
  });
for (const mode of [
  "reply-replay",
  "reply-replay-confirmed",
  "reply-replay-changed",
  "reply-replay-excess",
  "reply-replay-type",
] as const)
  test(`native ${mode} preserves one reply and distinguishes retransmission from conflict`, async () => {
    const f = await nativeTransport(mode);
    try {
      const diagnostics = () => ({
        requestCallbacks: f.requestCallbacks,
        replyAttempts: f.replyAttempts,
        identity: f.call.identity,
        outcomes: f.outcomes.map((outcome) => outcome.outcome),
        anomalies: f.anomalies,
        calls: f.unexpected.length,
        terminalEvents: f.terminalEvents,
        terminalEventData: f.terminalEventData,
        terminalRecords: f.terminalRecords,
        terminalEvidence: f.terminalEvidence(),
        terminalAnomalies: f.terminalAnomalies,
        fixtureStoragePath: f.fixtureStoragePath,
        safetyPortMatchesFixtureTerminal: f.safetyPortMatchesFixtureTerminal,
      });
      await nativeDeadline("native reply", f.reply(), diagnostics);
      const rejected =
        mode === "reply-replay-changed" ||
        mode === "reply-replay-excess" ||
        mode === "reply-replay-type";
      await nativeUntil(() =>
        f.outcomes.some(
          (o) => o.outcome === (rejected ? "uncertain" : "confirmed"),
        ),
      );
      assert.equal(
        f.outcomes.filter((o) => o.outcome === "confirmed").length,
        rejected ? 0 : 1,
      );
      if (mode === "reply-replay-confirmed")
        assert.equal(
          await nativeDeadline(
            "native terminal wait",
            f.runtime.waitForTurn(
              f.call.identity.threadId,
              f.call.identity.turnId,
            ),
            diagnostics,
          ),
          "completed",
        );
      assert.equal(f.anomalies.length > 0, rejected);
      if (rejected) {
        const diagnostic = f.unexpected[0]?.nativeReplay;
        assert.ok(diagnostic);
        assert.equal(
          diagnostic.runtimeGeneration,
          f.call.identity.runtimeGeneration,
        );
        assert.match(diagnostic.paramsDigest, /^[0-9a-f]{64}$/);
        assert.equal(diagnostic.identical, mode === "reply-replay-excess");
        assert.equal(
          diagnostic.acceptedReplays,
          mode === "reply-replay-excess" ? 1 : 0,
        );
        assert.equal(JSON.stringify(diagnostic).includes("Changed"), false);
      }
      let gates = 0;
      await assert.rejects(
        f.runtime.replyUserInput(
          f.call.identity,
          { answers: { q: { answers: ["Local"] } } },
          () => {
            gates++;
            return {
              replyIntentId: "duplicate",
              answerDigest: structuredAnswerDigest({
                q: { answers: ["Local"] },
              }),
            };
          },
        ),
      );
      assert.equal(gates, 0);
    } finally {
      await nativeDeadline(
        "native runtime stop",
        f.runtime.stop(),
        () => ({
          requestCallbacks: f.requestCallbacks,
          replyAttempts: f.replyAttempts,
          outcomes: f.outcomes.map((outcome) => outcome.outcome),
          anomalies: f.anomalies,
          terminalEvents: f.terminalEvents,
          terminalEventData: f.terminalEventData,
          terminalRecords: f.terminalRecords,
          terminalEvidence: f.terminalEvidence(),
          terminalAnomalies: f.terminalAnomalies,
          fixtureStoragePath: f.fixtureStoragePath,
          safetyPortMatchesFixtureTerminal: f.safetyPortMatchesFixtureTerminal,
        }),
        2000,
      );
    }
  });
for (const control of ["cancel", "interrupt"] as const)
  test(`native ${control} after confirmation retires replay eligibility without rewriting receipt`, async () => {
    const f = await nativeTransport("replay-after-stop");
    try {
      await f.reply();
      await nativeUntil(() =>
        f.outcomes.some((o) => o.outcome === "confirmed"),
      );
      const receipt = structuredClone(f.outcomes);
      if (control === "interrupt")
        await f.runtime.interruptTurn(
          f.call.identity.threadId,
          f.call.identity.turnId,
        );
      else {
        f.runtime.cancelUserInput(f.call.identity, "Stop after confirmation");
        const child = (
          f.runtime as unknown as { child: ChildProcessWithoutNullStreams }
        ).child;
        child.stdin.write(`${JSON.stringify({ method: "fixture/replay" })}\n`);
      }
      await f.runtime.waitForTurn(
        f.call.identity.threadId,
        f.call.identity.turnId,
      );
      assert.ok(f.anomalies.includes("stale-native-input"));
      assert.deepEqual(f.outcomes, receipt);
    } finally {
      await f.runtime.stop();
    }
  });
test("native exact replay without resolution never confirms delivery", async () => {
  const f = await nativeTransport("reply-replay-no-resolution");
  try {
    await f.reply();
    await new Promise((resolve) => setTimeout(resolve, QUIET_WINDOW_MS));
    assert.deepEqual(
      f.outcomes.map((o) => o.outcome),
      ["sent-unconfirmed"],
    );
    assert.deepEqual(f.anomalies, []);
    f.runtime.cancelUserInput(f.call.identity, "Stop");
    assert.equal(f.outcomes.at(-1)?.outcome, "uncertain");
  } finally {
    await f.runtime.stop();
  }
});
test("native exact replay during an outstanding stdin callback still requires successful write and resolution", async () => {
  const f = await nativeTransport("reply-replay");
  const child = (
    f.runtime as unknown as { child: ChildProcessWithoutNullStreams }
  ).child;
  const original = child.stdin.write.bind(child.stdin);
  const receiver = f.runtime as unknown as {
    receiveNativeRequest(
      child: ChildProcessWithoutNullStreams,
      id: string | number,
      input: unknown,
    ): boolean;
  };
  const receive = receiver.receiveNativeRequest.bind(f.runtime);
  let replayProcessed = false;
  receiver.receiveNativeRequest = (attached, id, input) => {
    const result = receive(attached, id, input);
    replayProcessed = true;
    return result;
  };
  let callback: ((error: Error | null) => void) | undefined;
  try {
    child.stdin.write = ((line: string, done: (error: Error | null) => void) =>
      original(line, () => {
        callback = done;
      })) as typeof child.stdin.write;
    const sent = f.reply();
    sent.catch(() => {});
    await nativeUntil(() => Boolean(callback));
    await nativeUntil(() => replayProcessed);
    assert.equal(f.outcomes.length, 0);
    assert.ok(callback);
    callback(null);
    await sent;
    await nativeUntil(() => f.outcomes.some((o) => o.outcome === "confirmed"));
    assert.deepEqual(f.anomalies, []);
  } finally {
    receiver.receiveNativeRequest = receive;
    child.stdin.write = original;
    await f.runtime.stop();
  }
});
test("replacement process reusing a typed RPC ID cannot receive an old answer", async () => {
  const f = await nativeTransport("no-resolution");
  try {
    await f.runtime.stop();
    assert.equal(f.runtime.currentUserInputGeneration(), undefined);
    let next!: import("../../src/standalone/native-input.js").RuntimeUserInputRequest;
    let resolve!: () => void;
    const received = new Promise<void>((done) => {
      resolve = done;
    });
    f.runtime.onUserInputRequest((request) => {
      next = request;
      resolve();
    });
    await f.runtime.start();
    const thread = await f.runtime.startThread(process.cwd());
    await f.runtime.startTurn(thread, process.cwd(), "replacement fixture");
    await received;
    assert.equal(next.identity.requestId, f.call.identity.requestId);
    assert.equal(next.identity.turnId, "native-turn-replacement");
    assert.notEqual(next.identity.turnId, f.call.identity.turnId);
    assert.notEqual(
      next.identity.runtimeGeneration,
      f.call.identity.runtimeGeneration,
    );
    const fixture = runtimeFixtures.get(f.runtime)?.fixture;
    assert.ok(fixture);
    const previousWork = fixture.bindTurn(
      f.call.identity.threadId,
      f.call.identity.turnId,
      f.call.identity.runtimeGeneration,
    );
    const replacementWork = fixture.bindTurn(
      next.identity.threadId,
      next.identity.turnId,
      next.identity.runtimeGeneration,
    );
    assert.notEqual(replacementWork, previousWork);
    let gates = 0;
    await assert.rejects(
      f.runtime.replyUserInput(
        f.call.identity,
        { answers: { q: { answers: ["Local"] } } },
        () => {
          gates++;
          return {
            replyIntentId: "old-intent",
            answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
          };
        },
      ),
    );
    assert.equal(gates, 0);
    assert.equal(f.outcomes.filter((o) => o.outcome === "confirmed").length, 0);
  } finally {
    await f.runtime.stop();
  }
});
for (const mode of [
  "unknown-version",
  "plan",
  "wrong-hash",
  "async-before",
] as const)
  test(`native ${mode} disables support before question exposure or answer effects`, async () => {
    const executable = join(
      process.cwd(),
      "test/execution/native-input-qualification/native-runtime-fixture.mjs",
    );
    const runtime = newTestRuntime(executable, {
      qualifiedExecutableHash:
        mode === "wrong-hash"
          ? "0".repeat(64)
          : createHash("sha256").update(readFileSync(executable)).digest("hex"),
      spawnEnvironment: () => ({
        ...process.env,
        CAB_UI01_NATIVE_TRANSPORT_FIXTURE: mode,
      }),
    });
    let requests = 0;
    const anomalies: string[] = [];
    runtime.onUserInputRequest(() => requests++);
    runtime.onUnexpectedRequest((request) => anomalies.push(request.method));
    try {
      await runtime.start();
      const thread = await runtime.startThread(process.cwd());
      await runtime.startTurn(thread, process.cwd(), "unsupported fixture");
      await nativeUntil(() => anomalies.length > 0);
      if (mode === "async-before") {
        await nativeUntil(() => anomalies.includes("unqualified-native-input"));
      }
      assert.equal(requests, 0);
    } finally {
      await runtime.stop();
    }
  });

for (const mode of [
  "two-turn-early",
  "two-turn-early-old-replay",
  "two-turn-early-conflict",
  "two-turn-early-async",
  "two-turn-early-plan",
  "two-turn-early-duplicate-resolution",
  "two-turn-early-late-replay",
  "two-turn-early-resolution",
] as const)
  test(`native adapter resumed thread ${mode} isolates early callback and historical receipt`, async () => {
    const executable = join(
      process.cwd(),
      "test/execution/native-input-qualification/native-runtime-fixture.mjs",
    );
    const runtime = newTestRuntime(executable, {
      qualifiedExecutableHash: createHash("sha256")
        .update(readFileSync(executable))
        .digest("hex"),
      spawnEnvironment: () => ({
        ...process.env,
        CAB_UI01_NATIVE_TRANSPORT_FIXTURE: mode,
      }),
    });
    const calls: import("../../src/standalone/native-input.js").RuntimeUserInputRequest[] =
      [];
    const outcomes: import("../../src/standalone/native-input.js").RuntimeUserInputOutcome[] =
      [];
    const anomalies: string[] = [];
    const terminalAnomalies: string[] = [];
    let secondResponseBound = false;
    runtime.onUserInputRequest((call) => {
      if (calls.length === 1)
        assert.equal(
          secondResponseBound,
          true,
          "second callback exposed before turn response",
        );
      calls.push(call);
    });
    runtime.onUserInputOutcome((outcome) => outcomes.push(outcome));
    runtime.onUnexpectedRequest((request) => anomalies.push(request.method));
    runtime.onTerminalAnomaly((anomaly) =>
      terminalAnomalies.push(anomaly.reason),
    );
    let replyAttempts = 0;
    const reply = (index: number) => {
      replyAttempts++;
      const call = calls[index];
      assert.ok(call);
      return runtime.replyUserInput(
        call.identity,
        { answers: { q: { answers: ["Local"] } } },
        () => ({
          replyIntentId: `intent-${index}`,
          answerDigest: structuredAnswerDigest({ q: { answers: ["Local"] } }),
        }),
      );
    };
    try {
      await runtime.start();
      const thread = await runtime.startThread(process.cwd());
      const firstTurn = await runtime.startTurn(
        thread,
        process.cwd(),
        "first fixture turn",
      );
      await nativeUntil(() => calls.length === 1);
      await reply(0);
      assert.equal(await runtime.waitForTurn(thread, firstTurn), "completed");
      const firstReceipt = outcomes.find((o) => o.outcome === "confirmed");
      assert.ok(firstReceipt);
      await runtime.resumeThread(thread);
      const secondTurn = await runtime.startTurn(
        thread,
        process.cwd(),
        "second fixture turn",
      );
      secondResponseBound = true;
      const rejected = [
        "two-turn-early-conflict",
        "two-turn-early-async",
        "two-turn-early-plan",
      ].includes(mode);
      if (mode === "two-turn-early-resolution") {
        await nativeUntil(
          () =>
            calls.length === 2 ||
            anomalies.includes("unqualified-native-input"),
        );
        let secondWrites = 0;
        await assert.rejects(
          runtime.replyUserInput(
            {
              requestId: 702,
              runtimeGeneration: firstReceipt.runtimeGeneration,
              threadId: thread,
              turnId: secondTurn,
              itemId: "native-item-2",
            },
            { answers: { q: { answers: ["Local"] } } },
            () => {
              secondWrites++;
              return {
                replyIntentId: "intent-second",
                answerDigest: structuredAnswerDigest({
                  q: { answers: ["Local"] },
                }),
              };
            },
          ),
          /unavailable/,
        );
        assert.equal(secondWrites, 0);
        assert.equal(calls.length, 1);
        assert.ok(anomalies.includes("native-resolution-before-qualification"));
        assert.equal(
          outcomes.filter((o) => o.outcome === "confirmed").length,
          1,
        );
      } else if (rejected) {
        await nativeUntil(() => anomalies.includes("unqualified-native-input"));
        assert.equal(calls.length, 1);
        assert.equal(
          outcomes.filter((o) => o.outcome === "confirmed").length,
          1,
        );
      } else {
        await nativeUntil(
          () => calls.length === 2,
          () => {
            const internals = runtime as unknown as {
              nativeTurns: Map<string, string>;
              nativeReadbacks: Map<
                string,
                {
                  input: unknown;
                  id: string | number;
                  requested: boolean;
                  responded: boolean;
                  replays: number;
                  invalid: boolean;
                }
              >;
            };
            const generation = runtime.currentUserInputGeneration();
            const fixture = runtimeFixtures.get(runtime)?.fixture;
            const terminal = (turnId: string) => {
              if (!generation || !fixture) return "fixture unavailable";
              try {
                return fixture.safety.terminal(thread, turnId, generation);
              } catch (error) {
                return error instanceof Error ? error.message : String(error);
              }
            };
            const pending = internals.nativeReadbacks.get(thread);
            return {
              secondTurn,
              calls: calls.map((call) => call.identity),
              replyAttempts,
              outcomes: outcomes.map((outcome) => outcome.outcome),
              anomalies,
              terminalAnomalies,
              currentTurn: internals.nativeTurns.get(thread),
              qualificationPresent: Boolean(calls[1]?.qualification),
              pending: pending
                ? {
                    input: pending.input,
                    id: pending.id,
                    requested: pending.requested,
                    responded: pending.responded,
                    replays: pending.replays,
                    invalid: pending.invalid,
                  }
                : null,
              firstTerminal: terminal(firstTurn),
              secondTerminal: terminal(secondTurn),
            };
          },
        );
        assert.equal(calls[1]?.identity.turnId, secondTurn);
        assert.equal(calls[1]?.identity.requestId, 702);
        const threadState = runtime as unknown as {
          threadSnapshots: Map<string, unknown>;
        };
        assert.equal(calls[1]?.qualification.threadId, thread);
        assert.equal(
          calls[1]?.qualification.runtimeGeneration,
          calls[1]?.identity.runtimeGeneration,
        );
        assert.ok(threadState.threadSnapshots.has(thread));
        const fixture = runtimeFixtures.get(runtime)?.fixture;
        assert.ok(fixture);
        const previousWork = fixture.bindTurn(
          thread,
          firstTurn,
          firstReceipt.runtimeGeneration,
        );
        const replacementWork = fixture.bindTurn(
          thread,
          secondTurn,
          calls[1]!.identity.runtimeGeneration,
        );
        assert.notEqual(previousWork, replacementWork);
        assert.equal(
          fixture.safety.terminal(
            thread,
            firstTurn,
            firstReceipt.runtimeGeneration,
          )?.workId,
          previousWork,
        );
        assert.equal(
          fixture.coordination.runtimeQuestionByEndpoint(calls[0]!.identity)
            ?.deliveryState,
          "confirmed",
        );
        await reply(1);
        assert.equal(
          await runtime.waitForTurn(thread, secondTurn),
          "completed",
        );
        assert.equal(
          outcomes.filter((o) => o.outcome === "confirmed").length,
          2,
        );
        if (mode === "two-turn-early-old-replay")
          assert.ok(anomalies.includes("stale-native-input"));
        else assert.deepEqual(anomalies, []);
      }
      assert.deepEqual(
        outcomes.find((o) => o.outcome === "confirmed"),
        firstReceipt,
      );
      await assert.rejects(reply(0), /unavailable/);
    } finally {
      await nativeDeadline("two-turn runtime stop", runtime.stop(), () => ({
        calls: calls.map((call) => call.identity),
        replyAttempts,
        outcomes: outcomes.map((outcome) => outcome.outcome),
        anomalies,
        terminalAnomalies,
      }));
    }
  });

test("archived resume rejection retains its exact correlated request and process before any turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-archived-resume-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    [
      `#!${process.execPath}`,
      "import { createInterface } from 'node:readline';",
      "const write = m => process.stdout.write(JSON.stringify(m) + '\\n');",
      "for await (const line of createInterface({input:process.stdin})) {",
      "const m=JSON.parse(line);",
      "if(m.method==='initialize') write({id:m.id,result:{}});",
      "if(m.method==='mcpServerStatus/list') write({id:m.id,result:{data:[],nextCursor:null}});",
      "if(m.method==='account/read') write({id:m.id,result:{account:{type:'chatgpt'}}});",
      "if(m.method==='config/read') write({id:m.id,result:{config:{approval_policy:'never',sandbox_mode:'workspace-write'}}});",
      "if(m.method==='thread/resume') write({id:m.id,error:{code:-32600,message:'session '+m.params.threadId+' is archived. Run `codex unarchive '+m.params.threadId+'` to unarchive it first.'}});",
      "}",
    ].join("\n"),
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable, {
    captureProcessIdentity: async () => ({
      processId: "synthetic-123",
      processStartedAt: "synthetic-birth",
      bootId: "synthetic-boot",
    }),
  });
  try {
    await runtime.start();
    runtimeFixtures
      .get(runtime)!
      .safetyPort.registerThreadTools("archived-thread", "0".repeat(64));
    await assert.rejects(
      runtime.resumeThread("archived-thread"),
      (error: unknown) => {
        const rejection = (
          error as {
            rejection?: {
              method: string;
              requestId: number;
              threadId: string;
              processIdentity: unknown;
            };
          }
        ).rejection;
        assert.ok(
          rejection,
          "positive rejection must retain structured RPC correlation",
        );
        assert.equal(rejection.method, "thread/resume");
        assert.equal(rejection.threadId, "archived-thread");
        assert.ok(Number.isSafeInteger(rejection.requestId));
        assert.deepEqual(rejection.processIdentity, runtime.processIdentity());
        return true;
      },
    );
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("archived RPC text cannot qualify wrong methods, identities or malformed responses", async (t) => {
  for (const mode of [
    "wrong-code",
    "wrong-thread",
    "malformed",
    "result-and-error",
    "method-empty",
    "params-present",
    "method-and-params",
    "string-id",
    "wrong-method",
    "no-response",
  ] as const)
    await t.test(mode, async () => {
      const root = mkdtempSync(join(tmpdir(), "cab-archived-negative-"));
      const executable = join(root, "fake-codex.mjs");
      const error = {
        code: mode === "wrong-code" ? -32000 : -32600,
        message: `session ${mode === "wrong-thread" ? "other-thread" : "archived-thread"} is archived. Run \`codex unarchive ${mode === "wrong-thread" ? "other-thread" : "archived-thread"}\` to unarchive it first.`,
      };
      writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          "import {createInterface} from 'node:readline';",
          "const write=m=>process.stdout.write(JSON.stringify(m)+'\\n');",
          "for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);",
          "if(m.method==='initialize')write({id:m.id,result:{}});",
          "if(m.method==='mcpServerStatus/list')write({id:m.id,result:{data:[],nextCursor:null}});",
          "if(m.method==='account/read')write({id:m.id,result:{account:{type:'chatgpt'}}});",
          "if(m.method==='config/read')write({id:m.id,result:{config:{approval_policy:'never',sandbox_mode:'workspace-write'}}});",
          `if(m.method==='${mode === "wrong-method" ? "thread/start" : "thread/resume"}' && '${mode}'!=='no-response')write({id:${mode === "string-id" ? "String(m.id)" : "m.id"},error:${JSON.stringify(mode === "malformed" ? { ...error, code: "-32600" } : error)},${mode === "result-and-error" ? "result:{}," : ""}${mode === "method-empty" || mode === "method-and-params" ? "method:''," : ""}${mode === "params-present" || mode === "method-and-params" ? "params:{malformed:true}," : ""}});`,
          "}",
        ].join("\n"),
      );
      chmodSync(executable, 0o700);
      const runtime = newTestRuntime(executable, {
        captureProcessIdentity: async () => ({
          processId: "synthetic-123",
          processStartedAt: "synthetic-birth",
          bootId: "synthetic-boot",
        }),
      });
      try {
        await runtime.start();
        runtimeFixtures
          .get(runtime)!
          .safetyPort.registerThreadTools("archived-thread", "0".repeat(64));
        const call =
          mode === "wrong-method"
            ? runtime.startThread(root)
            : runtime.resumeThread("archived-thread");
        await assert.rejects(
          mode === "no-response"
            ? bounded(
                call.then(() => undefined),
                30,
              )
            : call,
          (error: unknown) => {
            assert.equal(
              (error as { rejection?: unknown }).rejection,
              undefined,
            );
            return true;
          },
        );
      } finally {
        await runtime.stop();
        rmSync(root, { recursive: true, force: true });
      }
    });
});

test("diagnostic events carry tool metadata and observed settings only", async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-diagnostic-"));
  const executable = join(root, "fake-codex.mjs");
  const item = (method: string, it: unknown) => ({
    method,
    params: { threadId: "thread-1", turnId: "turn-1", item: it },
  });
  const events = [
    item("item/started", {
      id: "c1",
      type: "commandExecution",
      status: "inProgress",
      command: "ls",
      cwd: "/w",
    }),
    item("item/completed", {
      id: "c1",
      type: "commandExecution",
      status: "completed",
      command: "ls",
      cwd: "/w",
      exitCode: 0,
      aggregatedOutput: "out",
    }),
    item("item/completed", {
      id: "c2",
      type: "commandExecution",
      status: "completed",
      command: "x".repeat(4097),
      exitCode: 1,
      aggregatedOutput: "y".repeat(48 * 1024 + 1),
    }),
    item("item/completed", {
      id: "r1",
      type: "reasoning",
      status: "completed",
      summary: ["SECRET-SUMMARY"],
      content: ["SECRET-CONTENT"],
    }),
    item("item/completed", {
      id: "m1",
      type: "mcpToolCall",
      command: "no",
      server: "kb",
      tool: "search",
      arguments: { q: "SECRET-ARGS" },
    }),
    item("item/completed", {
      id: "f1",
      type: "fileChange",
      changes: [
        {
          path: join(root, "src", "a.ts"),
          kind: "update",
          diff: "SECRET-DIFF",
        },
        { path: "/etc/outside", kind: "add", diff: "SECRET-DIFF" },
      ],
    }),
    item("item/completed", { id: "u1", type: "somethingNew" }),
    item("item/completed", { id: "w1", type: "webSearch", query: "how to x" }),
    item("item/completed", {
      id: "m2",
      type: "mcpToolCall",
      server: "cab",
      tool: "cab_report_result",
    }),
    item("item/completed", {
      id: "f2",
      type: "fileChange",
      changes: Array.from({ length: 26 }, (_, i) => ({
        path: join(root, `f${i}`),
        kind: "add",
        diff: "",
      })),
    }),
    item("item/completed", { id: "a1", type: "agentMessage", text: "hi" }),
    item("item/completed", { id: "p1", type: "userMessage", text: "hi" }),
    { method: "item/completed", params: { threadId: "thread-1" } },
    {
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    },
  ];
  writeFileSync(
    executable,
    [
      `#!${process.execPath}`,
      "import { createInterface } from 'node:readline';",
      `const events = ${JSON.stringify(events)};`,
      "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
      "for await (const line of createInterface({ input: process.stdin })) {",
      "  const message = JSON.parse(line);",
      "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
      "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
      "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
      "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
      "  else if (message.method === 'thread/start') write({ id: message.id, result: { thread: { id: 'thread-' + (++globalThis.n || (globalThis.n = 1)) }, model: 'm', modelProvider: 'p', reasoningEffort: null, serviceTier: 'fast', approvalPolicy: 'never', sandbox: { type: 'workspaceWrite' } } });",
      "  else if (message.method === 'turn/start') {",
      "    for (const event of events) write(event);",
      "    write({ id: message.id, result: { turn: { id: 'turn-1' } } });",
      "  }",
      "}",
    ].join("\n"),
  );
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable);
  const captured: RuntimeDiagnosticEvent[] = [];
  const conversation: RuntimeConversationEvent[] = [];
  runtime.onConversationEvent((e) => conversation.push(e));
  let throwing = true;
  runtime.onDiagnosticEvent?.((event) => {
    captured.push(event);
    if (throwing) throw new Error("listener failure");
  });
  try {
    await bounded(runtime.start(), 3000);
    assert.equal(runtime.observedSettings?.("thread-1"), undefined);
    assert.equal(await bounded(runtime.startThread(root), 3000), "thread-1");
    assert.deepEqual(runtime.observedSettings?.("thread-1"), {
      model: "m",
      modelProvider: "p",
      reasoningEffort: null,
      serviceTier: "fast",
    });
    await bounded(
      runtime.startTurn("thread-1", root, "go", undefined, {
        networkAccess: false,
        reasoningSummary: true,
      }),
      3000,
    );
    assert.equal(
      await bounded(runtime.waitForTurn("thread-1", "turn-1"), 3000),
      "completed",
    );
    throwing = false;
    assert.deepEqual(
      captured.map((e) =>
        e.kind === "turn" ? "turn" : `${e.phase}:${e.itemType}`,
      ),
      [
        "started:commandExecution",
        "completed:commandExecution",
        "completed:commandExecution",
        "completed:reasoning",
        "completed:mcpToolCall",
        "completed:fileChange",
        "completed:somethingNew",
        "completed:webSearch",
        "completed:mcpToolCall",
        "completed:fileChange",
        "turn",
      ],
    );
    assert.deepEqual(captured[1], {
      kind: "item",
      phase: "completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "c1",
      itemType: "commandExecution",
      status: "completed",
      command: "ls",
      cwd: "/w",
      exitCode: 0,
      aggregatedOutput: "out",
    });
    const big = captured[2];
    assert.ok(big?.kind === "item");
    assert.deepEqual(big.command, { omitted: "size-limit", bytes: 4097 });
    assert.deepEqual(big.aggregatedOutput, {
      omitted: "size-limit",
      bytes: 48 * 1024 + 1,
    });
    assert.deepEqual(captured[3], {
      kind: "item",
      phase: "completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "r1",
      itemType: "reasoning",
      status: "completed",
    });
    assert.doesNotMatch(
      JSON.stringify(conversation),
      /SECRET-SUMMARY|SECRET-CONTENT/,
    );
    assert.equal(
      conversation.filter((e) => e.kind === "reasoning-summary").length,
      0,
    );
    const serialized = JSON.stringify(captured);
    assert.ok(!serialized.includes("SECRET"));
    assert.ok(!serialized.includes(root));
    assert.ok(!serialized.includes("/etc/outside"));
    assert.ok(!("command" in (captured[4] ?? {})));
    const field = (index: number, key: string) =>
      (captured[index] as unknown as Record<string, unknown>)[key];
    assert.equal(field(4, "target"), "kb/search");
    assert.deepEqual(field(5, "paths"), ["src/a.ts", "outside workspace"]);
    assert.equal(field(5, "target"), undefined);
    assert.equal(field(7, "target"), "how to x");
    assert.equal(field(8, "target"), undefined);
    assert.equal((field(9, "paths") as string[]).length, 25);
    assert.equal(field(9, "pathsTruncated"), true);
    assert.deepEqual(captured[10], {
      kind: "turn",
      threadId: "thread-1",
      turnId: "turn-1",
      status: "completed",
    });
    for (let index = 2; index <= 130; index += 1)
      await bounded(runtime.startThread(root), 3000);
    assert.equal(runtime.observedSettings?.("thread-1"), undefined);
    assert.equal(runtime.observedSettings?.("thread-3")?.model, "m");
    assert.equal(runtime.observedSettings?.("thread-130")?.model, "m");
    assert.equal(runtime.observedSettings?.("thread-131"), undefined);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

/** A fake App Server whose `model/list` has two pages and which echoes the configured settings. */
function settingsFakeRuntime(options: { failLists?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "codex-settings-"));
  const executable = join(root, "fake-codex.mjs");
  const log = join(root, "requests.jsonl");
  const source = [
    `#!${process.execPath}`,
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `const log = ${JSON.stringify(log)};`,
    `const failLists = ${JSON.stringify(options.failLists ?? 0)};`,
    "const efforts = (...names) => names.map((reasoningEffort) => ({ reasoningEffort }));",
    "const pages = [",
    "  { data: [{ model: 'm-default', isDefault: true, supportedReasoningEfforts: efforts('low', 'high') }], nextCursor: 'page-2' },",
    "  { data: [{ model: 'm-alt', isDefault: false, supportedReasoningEfforts: efforts('medium') }], nextCursor: null },",
    "];",
    "let lists = 0;",
    "let sandboxType = 'workspaceWrite';",
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "const reported = (params) => ({ thread: { id: 'thread-1' }, approvalPolicy: 'never', sandbox: { type: sandboxType }, model: params.model ?? 'm-default', modelProvider: 'fake', reasoningEffort: params.config?.model_reasoning_effort ?? 'low', serviceTier: null });",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  if (message.id !== undefined) appendFileSync(log, JSON.stringify({ method: message.method, params: message.params }) + '\\n');",
    "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
    "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  else if (message.method === 'model/list') {",
    "    lists += 1;",
    "    if (lists <= failLists) write({ id: message.id, error: { code: -32000, message: 'unavailable' } });",
    "    else write({ id: message.id, result: pages[message.params?.cursor ? 1 : 0] });",
    "  }",
    "  else if (message.method === 'thread/start' || message.method === 'thread/resume') write({ id: message.id, result: reported(message.params) });",
    "  else if (message.method === 'turn/start') { sandboxType = message.params.sandboxPolicy?.type ?? sandboxType; write({ id: message.id, result: { turn: { id: 'turn-1' } } }); }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable, { settingsRetryMs: 5 });
  const requests = (method: string) =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { method: string; params: unknown })
      .filter((request) => request.method === method)
      .map((request) => request.params);
  const cleanup = async () => {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, runtime, requests, cleanup };
}

async function eventually(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("configured settings are read from model/list and sent on thread and turn start", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await eventually(() => runtime.supportedSettings() !== undefined);
    assert.deepEqual(runtime.supportedSettings(), {
      default: ["low", "high"],
      "m-default": ["low", "high"],
      "m-alt": ["medium"],
    });
    assert.equal(requests("model/list").length, 2);
    const settings = { model: "m-alt", reasoningEffort: "medium" };
    assert.equal(
      await bounded(runtime.startThread(root, [], settings), 3000),
      "thread-1",
    );
    await bounded(
      runtime.startTurn("thread-1", root, "go", settings, {
        networkAccess: false,
        reasoningSummary: true,
      }),
      3000,
    );
    assert.deepEqual(requests("thread/start"), [
      {
        cwd: root,
        approvalPolicy: "never",
        sandbox: "workspace-write",
        ephemeral: false,
        model: "m-alt",
        config: { model_reasoning_effort: "medium" },
      },
    ]);
    const [turnStart] = requests("turn/start") as Record<string, unknown>[];
    assert.equal(turnStart?.summary, undefined);
    assert.equal(turnStart?.reasoningSummary, undefined);
    assert.equal(turnStart?.model, "m-alt");
    assert.equal(turnStart?.effort, "medium");
    assert.deepEqual(runtime.observedSettings("thread-1"), {
      model: "m-alt",
      modelProvider: "fake",
      reasoningEffort: "medium",
      serviceTier: null,
    });
  } finally {
    await cleanup();
  }
});

test("a profile without settings sends the same thread and turn start parameters", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(runtime.startTurn("thread-1", root, "go"), 3000);
    assert.deepEqual(requests("thread/start"), [
      {
        cwd: root,
        approvalPolicy: "never",
        sandbox: "workspace-write",
        ephemeral: false,
      },
    ]);
    assert.deepEqual(requests("turn/start"), [
      {
        threadId: "thread-1",
        cwd: root,
        input: [{ type: "text", text: "go" }],
        approvalPolicy: "never",
        sandboxPolicy: executionPolicy(root),
      },
    ]);
    // Settings with both values null are the same as none.
    await bounded(
      runtime.startTurn("thread-1", root, "again", {
        model: null,
        reasoningEffort: null,
      }),
      3000,
    );
    const turns = requests("turn/start") as Record<string, unknown>[];
    assert.equal("model" in (turns[1] ?? {}), false);
    assert.equal("effort" in (turns[1] ?? {}), false);
  } finally {
    await cleanup();
  }
});

test("a turn sends network access only when its admission policy enables it", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(runtime.startTurn("thread-1", root, "off"), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "on", undefined, {
        networkAccess: true,
      }),
      3000,
    );
    // Every turn states its policy, so an off turn after an on turn is off again.
    await bounded(
      runtime.startTurn("thread-1", root, "off again", undefined, {
        networkAccess: false,
      }),
      3000,
    );
    // Codex has no loopback-only control: local listening never changes its policy.
    for (const networkAccess of [false, true])
      await bounded(
        runtime.startTurn("thread-1", root, "listening", undefined, {
          networkAccess,
          localListening: true,
        }),
        3000,
      );
    const turns = requests("turn/start") as {
      sandboxPolicy: unknown;
      input: unknown;
    }[];
    assert.deepEqual(turns[0]?.sandboxPolicy, executionPolicy(root));
    assert.deepEqual(turns[1]?.sandboxPolicy, {
      ...executionPolicy(root),
      networkAccess: true,
    });
    assert.deepEqual(turns[2]?.sandboxPolicy, executionPolicy(root));
    assert.equal(executionPolicy(root).networkAccess, false);
    assert.deepEqual(turns[3]?.sandboxPolicy, executionPolicy(root));
    assert.deepEqual(turns[4]?.sandboxPolicy, executionPolicy(root, true));
  } finally {
    await cleanup();
  }
});

test("a skip-sandbox task turn sends full access, never to a read-only turn", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "skip", undefined, {
        networkAccess: false,
        skipSandbox: true,
      }),
      3000,
    );
    await bounded(runtime.startTurn("thread-1", root, "off"), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "draft", undefined, {
        networkAccess: false,
        access: "read-only",
        skipSandbox: true,
      }),
      3000,
    );
    const turns = requests("turn/start") as {
      sandboxPolicy: unknown;
      approvalPolicy: unknown;
    }[];
    assert.deepEqual(turns[0]?.sandboxPolicy, { type: "dangerFullAccess" });
    assert.equal(turns[0]?.approvalPolicy, "never");
    assert.deepEqual(turns[1]?.sandboxPolicy, executionPolicy(root));
    assert.deepEqual(turns[2]?.sandboxPolicy, {
      type: "readOnly",
      networkAccess: false,
    });
  } finally {
    await cleanup();
  }
});

test("a thread resumed after a skip-sandbox or read-only turn is accepted", async () => {
  const { root, runtime, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "skip", undefined, {
        networkAccess: false,
        skipSandbox: true,
      }),
      3000,
    );
    // The thread now reports dangerFullAccess, as the App Server does after such a turn.
    await bounded(runtime.resumeThread("thread-1", []), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "draft", undefined, {
        networkAccess: false,
        access: "read-only",
      }),
      3000,
    );
    await bounded(runtime.resumeThread("thread-1", []), 3000);
  } finally {
    await cleanup();
  }
});

test("a task turn's Git roots join the workspace in its writable roots, never a read-only turn's", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  const gitWritableRoots = [
    "/repo/objects",
    "/repo/reftable",
    "/repo/worktrees/repo-1",
  ];
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "write", undefined, {
        networkAccess: false,
        gitWritableRoots,
      }),
      3000,
    );
    await bounded(
      runtime.startTurn("thread-1", root, "draft", undefined, {
        networkAccess: false,
        access: "read-only",
        gitWritableRoots,
      }),
      3000,
    );
    const turns = requests("turn/start") as { sandboxPolicy: unknown }[];
    assert.deepEqual(turns[0]?.sandboxPolicy, {
      ...executionPolicy(root),
      writableRoots: [root, ...gitWritableRoots],
    });
    assert.deepEqual(turns[1]?.sandboxPolicy, {
      type: "readOnly",
      networkAccess: false,
    });
  } finally {
    await cleanup();
  }
});

test("a read-only turn sends the read-only policy without network and the next turn writes again", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    // The project's network setting never reaches a read-only turn.
    await bounded(
      runtime.startTurn("thread-1", root, "draft", undefined, {
        networkAccess: true,
        access: "read-only",
      }),
      3000,
    );
    await bounded(runtime.startTurn("thread-1", root, "ordinary"), 3000);
    const turns = requests("turn/start") as { sandboxPolicy: unknown }[];
    assert.deepEqual(turns[0]?.sandboxPolicy, {
      type: "readOnly",
      networkAccess: false,
    });
    assert.deepEqual(turns[1]?.sandboxPolicy, executionPolicy(root));
    // The thread itself still starts workspace-write.
    assert.deepEqual(
      (requests("thread/start") as { sandbox: string }[]).map(
        (request) => request.sandbox,
      ),
      ["workspace-write"],
    );
  } finally {
    await cleanup();
  }
});

test("preflight refuses values outside the runtime catalogue and never waits without settings", async () => {
  const { root, runtime, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    assert.equal(await runtime.preflightTurn({ workspace: root }), undefined);
    await eventually(() => runtime.supportedSettings() !== undefined);
    const preflight = (model: string | null, reasoningEffort: string | null) =>
      runtime.preflightTurn({
        workspace: root,
        settings: { model, reasoningEffort },
      });
    assert.equal(await preflight(null, null), undefined);
    assert.equal(await preflight("m-alt", "medium"), undefined);
    assert.equal(await preflight(null, "high"), undefined);
    assert.equal(
      await preflight("x", null),
      "Codex runtime unavailable: model x is not supported",
    );
    assert.equal(
      await preflight("m-alt", "high"),
      "Codex runtime unavailable: effort high is not supported for m-alt",
    );
  } finally {
    await cleanup();
  }
});

test("an unreadable catalogue is read again on its own, with backoff and one read at a time", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime({
    failLists: 3,
  });
  let wakes = 0;
  runtime.onAdmissionChange(() => {
    wakes += 1;
  });
  try {
    // A failed read does not fail start, and a profile without settings is never held.
    await bounded(runtime.start(), 3000);
    assert.equal(await runtime.preflightTurn({ workspace: root }), undefined);
    const settings = { model: "m-alt", reasoningEffort: "medium" };
    const reason = "Codex runtime unavailable: supported models are unknown";
    // Work with settings waits meanwhile, and asking again starts no concurrent read.
    for (let i = 0; i < 3; i += 1)
      assert.equal(
        await runtime.preflightTurn({ workspace: root, settings }),
        reason,
      );
    // No queued work is needed: the failure path schedules the reads (3 failures, then 2 pages).
    await eventually(() => runtime.supportedSettings() !== undefined);
    await eventually(() => wakes === 1);
    assert.equal(requests("model/list").length, 5);
    assert.equal(
      await runtime.preflightTurn({ workspace: root, settings }),
      undefined,
    );
    // Once known, nothing reads again.
    assert.equal(requests("model/list").length, 5);
  } finally {
    await cleanup();
  }
});

test("the catalogue's default entry is not a model name", async () => {
  const { root, runtime, requests, cleanup } = settingsFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await eventually(() => runtime.supportedSettings() !== undefined);
    assert.equal(
      await runtime.preflightTurn({
        workspace: root,
        settings: { model: "default", reasoningEffort: null },
      }),
      "Codex runtime unavailable: model default is not supported",
    );
    assert.equal(requests("model/list").length, 2);
  } finally {
    await cleanup();
  }
});

test("thread archival reconciles stored status across pages and validates RPC responses", async () => {
  const runtime = newTestRuntime();
  const internals = runtime as unknown as {
    request(
      method: string,
      params: unknown,
      beforeResolve?: unknown,
      options?: { timeout?: boolean },
    ): Promise<unknown>;
  };
  let archived = false;
  const calls: string[] = [];
  internals.request = async (method, params, _beforeResolve, options) => {
    calls.push(method);
    const input = params as {
      threadId?: string;
      cursor?: string;
      sourceKinds?: string[];
    };
    if (method === "thread/list") {
      assert.ok(input.sourceKinds?.includes("appServer"));
      if (!input.cursor)
        return { data: [{ id: "other-thread" }], nextCursor: "page2" };
      return { data: archived ? [{ id: "cab-thread" }] : [], nextCursor: null };
    }
    assert.equal(input.threadId, "cab-thread");
    assert.deepEqual(options, { timeout: false });
    archived = method === "thread/archive";
    return {};
  };
  await runtime.setThreadArchived("cab-thread", true);
  await runtime.setThreadArchived("cab-thread", true);
  await runtime.setThreadArchived("cab-thread", false);
  await runtime.setThreadArchived("cab-thread", false);
  assert.equal(calls.filter((method) => method === "thread/archive").length, 1);
  assert.equal(
    calls.filter((method) => method === "thread/unarchive").length,
    1,
  );
  internals.request = async () => ({ data: [{ id: 42 }], nextCursor: null });
  await assert.rejects(runtime.setThreadArchived("cab-thread", true));
  internals.request = async () => ({ data: [], nextCursor: "repeated" });
  await assert.rejects(
    runtime.setThreadArchived("cab-thread", true),
    /did not advance/,
  );
  internals.request = async (method) =>
    method === "thread/list" ? { data: [], nextCursor: null } : null;
  await assert.rejects(runtime.setThreadArchived("cab-thread", true));
});

test("archive mutations keep their ordering fence beyond the RPC timeout and stop rejects them", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const runtime = newTestRuntime();
  const child = {
    stdin: {
      write: (_line: string, callback: (error: Error | null) => void) => {
        callback(null);
        return true;
      },
    },
  } as unknown as ChildProcessWithoutNullStreams;
  const internal = runtime as unknown as {
    child: ChildProcessWithoutNullStreams;
    pending: Map<number, unknown>;
    request(
      method: string,
      params: unknown,
      beforeResolve: undefined,
      options: { timeout: boolean },
    ): Promise<unknown>;
    receive(child: ChildProcessWithoutNullStreams, line: string): void;
  };
  internal.child = child;
  let settled = false;
  const archive = internal
    .request("thread/archive", { threadId: "cab-thread" }, undefined, {
      timeout: false,
    })
    .then(() => {
      settled = true;
    });
  mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(settled, false);
  const id = [...internal.pending.keys()][0]!;
  internal.receive(child, JSON.stringify({ id, result: {} }));
  await archive;
  const restore = internal.request(
    "thread/unarchive",
    { threadId: "cab-thread" },
    undefined,
    { timeout: false },
  );
  const rejected = assert.rejects(restore, /Runtime stopped/);
  mock.timers.tick(60_000);
  assert.equal(internal.pending.size, 1);
  await runtime.stop();
  await rejected;
});

test("stop awaits the owned child after the SIGKILL fallback", {
  timeout: 10000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-force-exit-"));
  const executable = join(root, "fake-codex.mjs");
  writeFileSync(
    executable,
    `#!${process.execPath}
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) process.exit(0);
process.on("SIGTERM", () => {});
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.id === undefined) continue;
  let result = {};
  if (message.method === "account/read") result = { account: { type: "chatgpt" } };
  if (message.method === "mcpServerStatus/list") result = { data: [], nextCursor: null };
  if (message.method === "config/read") result = { config: { approval_policy: "never", sandbox_mode: "workspace-write" } };
  process.stdout.write(JSON.stringify({ id: message.id, result }) + "\\n");
}
`,
    { mode: 0o700 },
  );
  const runtime = newTestRuntime(executable);
  try {
    await runtime.start();
    const child = (
      runtime as unknown as { child: ChildProcessWithoutNullStreams }
    ).child;
    let exited = false;
    child.once("exit", () => {
      exited = true;
    });
    await runtime.stop();
    assert.equal(exited, true, "stop does not resolve at kill submission");
    assert.equal(child.signalCode, "SIGKILL");
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("stop during a failed spawn does not wait for an exit event", {
  timeout: 6000,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "cab-codex-failed-spawn-"));
  const runtime = newTestRuntime(join(root, "missing-codex"));
  const rejected = assert.rejects(runtime.start(), /ENOENT|Runtime stopped/);
  try {
    await bounded(Promise.all([runtime.stop(), rejected]), 1000);
  } finally {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A fake App Server for sandbox escalation: each turn's prompt says what it sends. `escalate`
 * asks one command approval and, once answered, completes the item and the turn; `escalate-end`
 * asks and ends the turn unanswered; `others` sends every other approval kind. A resume reports
 * the last turn's approval policy, or `corrupt-policy` makes it report a widened one. `review-*`
 * prompts send reviewer notifications: `review-approve` approves and runs its item; `review-deny`
 * denies and waits for an overrule, then retries under a fresh review (`-end` ends the turn at
 * once, `-error` rejects the overrule, `-late` ends the turn before answering it, `-crash` exits);
 * `review-other`, `review-malformed` and `review-relative` send reviews cab does not record, and
 * `review-late` sends one after its turn ended; `review-overlap` first ends the previous turn,
 * then answers its start and approves a review; `review-early-end` ends its own turn before
 * answering its start, then sends a review.
 */
function escalationFakeRuntime() {
  const root = mkdtempSync(join(tmpdir(), "codex-escalation-"));
  const executable = join(root, "fake-codex.mjs");
  const log = join(root, "messages.jsonl");
  const source = [
    `#!${process.execPath}`,
    "import { appendFileSync } from 'node:fs';",
    "import { createInterface } from 'node:readline';",
    `const log = ${JSON.stringify(log)};`,
    "const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
    "let policy = 'never';",
    "let turns = 0;",
    "const asked = new Map();",
    "const resend = new Map();",
    "let denied;",
    "const finish = (turnId) => write({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: turnId, status: 'completed' } } });",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const message = JSON.parse(line);",
    "  appendFileSync(log, JSON.stringify(message) + '\\n');",
    "  if (message.method === 'initialize') write({ id: message.id, result: {} });",
    "  else if (message.method === 'mcpServerStatus/list') write({ id: message.id, result: { data: [], nextCursor: null } });",
    "  else if (message.method === 'account/read') write({ id: message.id, result: { account: { type: 'chatgpt' } } });",
    "  else if (message.method === 'config/read') write({ id: message.id, result: { config: { approval_policy: 'never', sandbox_mode: 'workspace-write' } } });",
    "  else if (message.method === 'model/list') write({ id: message.id, result: { data: [{ model: 'm', isDefault: true, supportedReasoningEfforts: [] }], nextCursor: null } });",
    "  else if (message.method === 'thread/start' || message.method === 'thread/resume') write({ id: message.id, result: { thread: { id: 'thread-1' }, approvalPolicy: policy, sandbox: { type: 'workspaceWrite' }, model: 'm', modelProvider: 'fake', reasoningEffort: null, serviceTier: null } });",
    "  else if (message.method === 'turn/start') {",
    "    const turnId = 'turn-' + ++turns;",
    "    const prompt = message.params.input[0].text;",
    "    policy = prompt === 'corrupt-policy' ? { granular: { sandbox_approval: true, rules: true, mcp_elicitations: false, skill_approval: false, request_permissions: false } } : message.params.approvalPolicy;",
    "    if (prompt === 'review-overlap') finish('turn-' + (turns - 1));",
    "    if (prompt === 'review-early-end') finish(turnId);",
    "    write({ id: message.id, result: { turn: { id: turnId } } });",
    "    const base = { threadId: 'thread-1', turnId };",
    "    const review = (reviewId, status, targetItemId, action) => { const p = { ...base, reviewId, targetItemId, action: action ?? { type: 'command', source: 'shell', command: 'node chromium.mjs', cwd: message.params.cwd } }; write({ method: 'item/autoApprovalReview/started', params: { ...p, startedAtMs: 1, review: { status: 'inProgress', riskLevel: null, userAuthorization: null, rationale: null } } }); write({ method: 'item/autoApprovalReview/completed', params: { ...p, startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent', review: { status, riskLevel: status === 'approved' ? 'low' : 'high', userAuthorization: 'unknown', rationale: 'because ' + status } } }); };",
    "    const mcp = (toolName) => ({ type: 'mcpToolCall', server: 'arr', toolName, connectorId: null, connectorName: null, toolTitle: null });",
    "    if (prompt === 'review-mcp') { review('rv-' + turns, 'approved', 'mcp-' + turns, mcp('arr_status')); write({ method: 'item/completed', params: { ...base, item: { id: 'mcp-' + turns, type: 'mcpToolCall', server: 'arr', tool: 'arr_status', status: 'completed', durationMs: 40, result: 'OUTPUT_SENTINEL' } } }); review('rv-x' + turns, 'approved', null, mcp('radarr_search')); finish(turnId); }",
    "    if (prompt === 'review-mcp-other') { review('rv-' + turns, 'approved', 'mcp-' + turns, { type: 'mcpToolCall', server: 'arr' }); finish(turnId); }",
    "    const ran = (itemId) => write({ method: 'item/completed', params: { ...base, item: { id: itemId, type: 'commandExecution', status: 'completed', exitCode: 0, durationMs: 50, aggregatedOutput: 'OUTPUT_SENTINEL' } } });",
    "    if (prompt === 'review-approve') { review('rv-' + turns, 'approved', 'item-' + turns); ran('item-' + turns); finish(turnId); }",
    "    if (prompt.startsWith('review-deny')) { if (prompt === 'review-deny-mcp') review('rv-' + turns, 'denied', null, mcp('radarr_delete_queue_item')); else review('rv-' + turns, 'denied', 'item-' + turns); denied = { turnId, review, ran, prompt }; if (prompt === 'review-deny-end') finish(turnId); if (prompt === 'review-deny-crash') setTimeout(() => process.exit(1), 50); }",
    "    if (prompt === 'review-other') { review('rv-' + turns, 'approved', null, { type: 'networkAccess', target: 'x', host: 'x', protocol: 'https', port: 443 }); finish(turnId); }",
    "    if (prompt === 'review-relative') { review('rv-' + turns, 'denied', 'item-' + turns, { type: 'command', source: 'shell', command: 'node chromium.mjs', cwd: 'subdir' }); finish(turnId); }",
    "    if (prompt === 'review-overlap') { review('rv-' + turns, 'approved', 'item-' + turns); ran('item-' + turns); finish(turnId); }",
    "    if (prompt === 'review-early-end') review('rv-' + turns, 'aborted', 'item-' + turns);",
    "    if (prompt === 'review-late') { finish(turnId); review('rv-' + turns, 'aborted', 'item-' + turns); }",
    "    if (prompt === 'review-malformed') { write({ method: 'item/autoApprovalReview/completed', params: { ...base, reviewId: 'bad', targetItemId: 'i', review: { status: 'weird' }, action: { type: 'command', command: 'x', cwd: '/' } } }); finish(turnId); }",
    "    if (prompt.startsWith('escalate')) {",
    "      asked.set('esc-' + turns, turnId);",
    "      write({ id: 'esc-' + turns, method: 'item/commandExecution/requestApproval', params: { ...base, itemId: 'item-' + turns, command: 'node chromium.mjs', cwd: message.params.cwd, reason: 'needs host Chromium', proposedExecpolicyAmendment: ['node'] } });",
    "      if (prompt === 'escalate-end') finish(turnId);",
    "      if (prompt === 'escalate-twice') { const again = { id: 'esc-' + turns, method: 'item/commandExecution/requestApproval', params: { ...base, itemId: 'item-' + turns, command: 'node chromium.mjs', cwd: message.params.cwd, reason: 'needs host Chromium' } }; write(again); resend.set(again.id, again); }",
    "      if (prompt === 'escalate-withdrawn') { write({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 'esc-' + turns } }); write({ method: 'item/completed', params: { ...base, item: { id: 'item-' + turns, type: 'commandExecution', status: 'declined', exitCode: null } } }); finish(turnId); }",
    "      if (prompt === 'escalate-crash') setTimeout(() => process.exit(1), 50);",
    "      if (prompt === 'escalate-settled') { write({ method: 'item/completed', params: { ...base, item: { id: 'item-' + turns, type: 'commandExecution', status: 'declined', exitCode: null } } }); finish(turnId); }",
    "    } else if (prompt === 'stray-resolution') {",
    "      write({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 'stray' } });",
    "      finish(turnId);",
    "    } else if (prompt === 'network') {",
    "      write({ id: 'net', method: 'item/commandExecution/requestApproval', params: { ...base, itemId: 'n', command: 'curl x', cwd: message.params.cwd, networkApprovalContext: { host: 'example.invalid' } } });",
    "    } else if (prompt === 'others') {",
    "      write({ id: 'file', method: 'item/fileChange/requestApproval', params: { ...base, itemId: 'f' } });",
    "      write({ id: 'perm', method: 'item/permissions/requestApproval', params: { ...base, itemId: 'p' } });",
    "      write({ id: 'patch', method: 'applyPatchApproval', params: base });",
    "      write({ id: 'exec', method: 'execCommandApproval', params: base });",
    "      write({ id: 'cmd', method: 'item/commandExecution/requestApproval', params: { ...base, itemId: 'c', command: 'ls', cwd: message.params.cwd } });",
    "    }",
    "  } else if (message.method === 'thread/approveGuardianDeniedAction') {",
    "    if (denied?.prompt === 'review-deny-error') { write({ id: message.id, error: { code: -32600, message: 'rejected' } }); finish(denied.turnId); denied = undefined; }",
    "    else if (denied?.prompt === 'review-deny-late') { finish(denied.turnId); write({ id: message.id, result: {} }); denied = undefined; }",
    "    else if (denied) { write({ id: message.id, result: {} }); denied.review('rv-retry', 'approved', 'item-retry'); denied.ran('item-retry'); finish(denied.turnId); denied = undefined; }",
    "    else write({ id: message.id, error: { code: -32600, message: 'no denial' } });",
    "  } else if (message.method === 'turn/interrupt') {",
    "    write({ id: message.id, result: {} });",
    "    write({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 'esc-' + turns } });",
    "    finish(message.params.turnId);",
    "  } else if (message.method === undefined && asked.has(message.id)) {",
    "    const turnId = asked.get(message.id);",
    "    const accepted = message.result?.decision === 'accept';",
    "    if (resend.has(message.id)) { write(resend.get(message.id)); resend.delete(message.id); }",
    "    write({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: message.id } });",
    "    write({ method: 'item/completed', params: { threadId: 'thread-1', turnId, item: { id: message.id.replace('esc', 'item'), type: 'commandExecution', status: accepted ? 'completed' : 'declined', exitCode: accepted ? 3 : null, ...(accepted ? { durationMs: 1234 } : {}), aggregatedOutput: 'OUTPUT_SENTINEL' } } });",
    "    finish(turnId);",
    "  }",
    "}",
  ].join("\n");
  writeFileSync(executable, source);
  chmodSync(executable, 0o700);
  const runtime = newTestRuntime(executable, { settingsRetryMs: 5 });
  const messages = () =>
    readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const replies = (id: string) =>
    messages().filter((m) => m.id === id && m.method === undefined);
  const cleanup = async () => {
    await runtime.stop();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, runtime, messages, replies, cleanup };
}

const escalationPolicy = {
  networkAccess: false,
  sandboxEscalation: "approval" as const,
};
const autoReviewPolicy = {
  networkAccess: false,
  sandboxEscalation: "auto-review" as const,
};

test("an escalate-auto-review turn sends the sandbox-only granular policy with reviewer auto_review and still routes a client escalation", async () => {
  const { root, runtime, messages, cleanup } = escalationFakeRuntime();
  const escalations: Array<{ kind: string }> = [];
  runtime.onSandboxEscalation((event) => {
    escalations.push(event);
    return true;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => escalations.length === 1);
    assert.equal(escalations[0]?.kind, "requested");
    const [turn] = messages()
      .filter((m) => m.method === "turn/start")
      .map((m) => m.params as Record<string, unknown>);
    assert.deepEqual(turn?.approvalPolicy, {
      granular: {
        sandbox_approval: true,
        rules: false,
        mcp_elicitations: false,
        skill_approval: false,
        request_permissions: false,
      },
    });
    assert.equal(turn?.approvalsReviewer, "auto_review");
    assert.deepEqual(turn?.sandboxPolicy, executionPolicy(root));
    // A resume reports the persisted sandbox-only policy, which is accepted.
    await bounded(runtime.resumeThread("thread-1", []), 3000);
  } finally {
    await cleanup();
  }
});

test("reviewer notifications of an escalate-auto-review turn are emitted with their item's exit code and duration, never its output", async () => {
  const { root, runtime, cleanup } = escalationFakeRuntime();
  const events: Array<Record<string, unknown>> = [];
  const unexpected: unknown[] = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxReview((event) =>
    events.push(event as unknown as Record<string, unknown>),
  );
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turnId = await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-approve",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 3);
    const identity = {
      runtimeGeneration: runtime.currentUserInputGeneration(),
      threadId: "thread-1",
      turnId,
      reviewId: "rv-1",
      targetItemId: "item-1",
    };
    const review = {
      kind: "review",
      identity,
      command: "node chromium.mjs",
      cwd: root,
      overrulable: false,
    };
    assert.deepEqual(events, [
      {
        ...review,
        status: "inProgress",
        riskLevel: null,
        rationale: null,
      },
      {
        ...review,
        status: "approved",
        riskLevel: "low",
        rationale: "because approved",
      },
      {
        kind: "itemCompleted",
        target: {
          runtimeGeneration: identity.runtimeGeneration,
          threadId: "thread-1",
          turnId,
          targetItemId: "item-1",
        },
        exitCode: 0,
        durationMs: 50,
      },
    ]);
    assert.ok(!JSON.stringify(events).includes("OUTPUT_SENTINEL"));
    assert.deepEqual(unexpected, []);
  } finally {
    await cleanup();
  }
});

test("reviews cab did not ask for, of other actions, without a target or of another shape are not recorded and are reported as unexpected", async () => {
  const { root, runtime, cleanup } = escalationFakeRuntime();
  const events: unknown[] = [];
  const unexpected: Array<{ method: string; turnId?: string }> = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxReview((event) => events.push(event));
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turns = [];
    // Each turn's reviews are read before the next turn starts, which would end them.
    for (const [prompt, policy, reviews] of [
      ["review-other", autoReviewPolicy, 2],
      ["review-malformed", autoReviewPolicy, 1],
      ["review-relative", autoReviewPolicy, 2],
      ["review-approve", escalationPolicy, 2],
      ["review-approve", undefined, 2],
    ] as const) {
      const before = unexpected.length;
      turns.push(
        await bounded(
          runtime.startTurn("thread-1", root, prompt, undefined, policy),
          3000,
        ),
      );
      await eventually(() => unexpected.length === before + reviews);
    }
    assert.deepEqual(events, []);
    assert.ok(
      unexpected.every((u) => u.method.startsWith("item/autoApprovalReview/")),
    );
    assert.deepEqual([...new Set(unexpected.map((u) => u.turnId))], turns);
  } finally {
    await cleanup();
  }
});

test("a turn sends the connector review policy only at auto-review with reviewed connector calls", async () => {
  const { root, runtime, messages, cleanup } = escalationFakeRuntime();
  const reviewed = { model: null, reasoningEffort: null, mcpReview: true };
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    for (const [settings, policy] of [
      [reviewed, autoReviewPolicy],
      [reviewed, escalationPolicy],
      [undefined, autoReviewPolicy],
      [reviewed, undefined],
    ] as const) {
      await bounded(
        runtime.startTurn("thread-1", root, "plain", settings, policy),
        3000,
      );
      // A resume reports the persisted policy, which is accepted.
      await bounded(runtime.resumeThread("thread-1", []), 3000);
    }
    const policies = messages()
      .filter((m) => m.method === "turn/start")
      .map((m) => (m.params as Record<string, unknown>).approvalPolicy);
    const granular = (mcp_elicitations: boolean) => ({
      granular: {
        sandbox_approval: true,
        rules: false,
        mcp_elicitations,
        skill_approval: false,
        request_permissions: false,
      },
    });
    assert.deepEqual(policies, [
      granular(true),
      granular(false),
      granular(false),
      "never",
    ]);
  } finally {
    await cleanup();
  }
});

test("a connector call review is emitted as server/tool in the workspace root, with its item's completion, never its output", async () => {
  const { root, runtime, cleanup } = escalationFakeRuntime();
  const events: Array<Record<string, unknown>> = [];
  const unexpected: Array<{ method: string }> = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxReview((event) =>
    events.push(event as unknown as Record<string, unknown>),
  );
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turnId = await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-mcp",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 5);
    const target = {
      runtimeGeneration: runtime.currentUserInputGeneration(),
      threadId: "thread-1",
      turnId,
    };
    const review = (reviewId: string, targetItemId: string, tool: string) => ({
      kind: "review",
      identity: { ...target, reviewId, targetItemId },
      actionKind: "connector",
      command: `arr/${tool}`,
      cwd: root,
      status: "approved",
      riskLevel: "low",
      rationale: "because approved",
      overrulable: false,
    });
    assert.deepEqual(events.slice(1, 5), [
      review("rv-1", "mcp-1", "arr_status"),
      {
        kind: "itemCompleted",
        target: { ...target, targetItemId: "mcp-1" },
        exitCode: null,
        durationMs: 40,
      },
      {
        ...review("rv-x1", "rv-x1", "radarr_search"),
        status: "inProgress",
        riskLevel: null,
        rationale: null,
      },
      // With no target item, the review id is its target and no item completes it.
      review("rv-x1", "rv-x1", "radarr_search"),
    ]);
    assert.ok(!JSON.stringify(events).includes("OUTPUT_SENTINEL"));
    assert.deepEqual(unexpected, []);
    // A connector action missing its tool is still unexpected.
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-mcp-other",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => unexpected.length === 2);
    assert.equal(events.length, 5);
  } finally {
    await cleanup();
  }
});

test("a connector call denial is overrulable while its turn runs", async () => {
  const { root, runtime, messages, cleanup } = escalationFakeRuntime();
  const events: Array<Record<string, unknown>> = [];
  runtime.onSandboxReview((event) =>
    events.push(event as unknown as Record<string, unknown>),
  );
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-deny-mcp",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 2);
    const denial = events[1] as {
      identity: Parameters<CodexRuntime["overruleSandboxDenial"]>[0];
      command: string;
      status: string;
      overrulable: boolean;
    };
    assert.equal(denial.command, "arr/radarr_delete_queue_item");
    assert.equal(denial.status, "denied");
    assert.equal(denial.overrulable, true);
    assert.equal(await runtime.overruleSandboxDenial(denial.identity), true);
    const [sent] = messages().filter(
      (m) => m.method === "thread/approveGuardianDeniedAction",
    );
    assert.ok(sent);
    assert.equal(
      (sent.params as { event: { action: { type: string } } }).event.action
        .type,
      "mcpToolCall",
    );
  } finally {
    await cleanup();
  }
});

test("a review that arrives after its turn ended is neither recorded nor held", async () => {
  const { root, runtime, cleanup } = escalationFakeRuntime();
  const events: unknown[] = [];
  const unexpected: unknown[] = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxReview((event) => events.push(event));
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-late",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    // The next turn's start proves the late review was read first.
    await bounded(runtime.startTurn("thread-1", root, "plain"), 3000);
    assert.deepEqual(events, []);
    assert.deepEqual(unexpected, []);
  } finally {
    await cleanup();
  }
});

test("an earlier turn ending after a new review turn starts leaves the new turn's reviews recorded", async () => {
  // The earlier turn stays running, a review turn on its denial or a turn without the level;
  // cab starts the next before seeing it end.
  for (const [prompt, policy] of [
    ["review-deny", autoReviewPolicy],
    ["plain", undefined],
  ] as const) {
    const { root, runtime, cleanup } = escalationFakeRuntime();
    const events: Array<{ kind: string; identity?: { turnId: string } }> = [];
    const unexpected: unknown[] = [];
    runtime.onUnexpectedRequest((request) => unexpected.push(request));
    runtime.onSandboxReview((event) => events.push(event));
    try {
      await bounded(runtime.start(), 3000);
      await bounded(runtime.startThread(root), 3000);
      await bounded(
        runtime.startTurn("thread-1", root, prompt, undefined, policy),
        3000,
      );
      if (prompt === "review-deny") await eventually(() => events.length === 2);
      const next = await bounded(
        runtime.startTurn(
          "thread-1",
          root,
          "review-overlap",
          undefined,
          autoReviewPolicy,
        ),
        3000,
      );
      await eventually(() => events.some((e) => e.kind === "itemCompleted"));
      assert.deepEqual(unexpected, [], prompt);
      assert.equal(
        events.filter((e) => e.kind === "review" && e.identity?.turnId === next)
          .length,
        2,
        prompt,
      );
    } finally {
      await cleanup();
    }
  }
});

test("a review turn that ends before its start is answered drops its late reviews", async () => {
  const { root, runtime, cleanup } = escalationFakeRuntime();
  const events: Array<{ kind: string; identity?: { turnId: string } }> = [];
  const unexpected: unknown[] = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxReview((event) => events.push(event));
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    // A replaced review turn is still running, so this is the turn's own completion.
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-deny",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 2);
    const early = await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-early-end",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    // The next turn's start proves the late review was read first.
    await bounded(runtime.startTurn("thread-1", root, "plain"), 3000);
    assert.deepEqual(unexpected, []);
    assert.ok(events.every((e) => e.identity?.turnId !== early));
  } finally {
    await cleanup();
  }
});

test("a reviewer denial is overruled once while its turn runs, and the retry is reviewed again", async () => {
  const { root, runtime, messages, cleanup } = escalationFakeRuntime();
  const events: Array<Record<string, unknown>> = [];
  runtime.onSandboxReview((event) =>
    events.push(event as unknown as Record<string, unknown>),
  );
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turnId = await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "review-deny",
        undefined,
        autoReviewPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 2);
    const denial = events[1] as {
      identity: Parameters<CodexRuntime["overruleSandboxDenial"]>[0];
      status: string;
      overrulable: boolean;
    };
    assert.equal(denial.status, "denied");
    assert.equal(denial.overrulable, true);
    assert.equal(await runtime.overruleSandboxDenial(denial.identity), true);
    assert.equal(await runtime.overruleSandboxDenial(denial.identity), false);
    const sent = messages().filter(
      (m) => m.method === "thread/approveGuardianDeniedAction",
    );
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]?.params, {
      threadId: "thread-1",
      event: {
        id: "rv-1",
        target_item_id: "item-1",
        turn_id: turnId,
        status: "denied",
        risk_level: "high",
        user_authorization: "unknown",
        rationale: "because denied",
        decision_source: "agent",
        action: {
          type: "command",
          source: "shell",
          command: "node chromium.mjs",
          cwd: root,
        },
      },
    });
    await eventually(() => events.some((e) => e.kind === "itemCompleted"));
    const retry = events.filter(
      (e) =>
        e.kind === "review" &&
        (e.identity as { reviewId: string }).reviewId === "rv-retry",
    );
    assert.deepEqual(
      retry.map((e) => e.status),
      ["inProgress", "approved"],
    );
    // The turn ended after a delivered overrule; nothing is left to end.
    assert.ok(events.every((e) => e.kind !== "overruleEnded"));
  } finally {
    await cleanup();
  }
});

test("a denial can no longer be overruled once its turn ends, is interrupted or its runtime is lost, and a rejected overrule returns false", async () => {
  for (const [prompt, reason] of [
    ["review-deny-end", "Turn ended"],
    ["review-deny", "Turn interrupted"],
    ["review-deny", "New turn requested"],
    ["review-deny-crash", "Runtime lost"],
    ["review-deny-error", null],
    // Codex accepts it, but its answer arrives after the turn ended.
    ["review-deny-late", null],
  ] as const) {
    const { root, runtime, messages, cleanup } = escalationFakeRuntime();
    const events: Array<Record<string, unknown>> = [];
    runtime.onSandboxReview((event) =>
      events.push(event as unknown as Record<string, unknown>),
    );
    try {
      await bounded(runtime.start(), 3000);
      await bounded(runtime.startThread(root), 3000);
      const turnId = await bounded(
        runtime.startTurn(
          "thread-1",
          root,
          prompt,
          undefined,
          autoReviewPolicy,
        ),
        3000,
      );
      await eventually(() => events.length >= 2);
      const identity = (
        events[1] as {
          identity: Parameters<CodexRuntime["overruleSandboxDenial"]>[0];
        }
      ).identity;
      if (reason === "Turn interrupted")
        await bounded(runtime.interruptTurn("thread-1", turnId), 3000);
      if (reason === "New turn requested")
        await bounded(runtime.startTurn("thread-1", root, "plain"), 3000);
      if (reason !== null) {
        await eventually(() => events.some((e) => e.kind === "overruleEnded"));
        assert.deepEqual(events.at(-1), {
          kind: "overruleEnded",
          identity,
          reason,
        });
      }
      assert.equal(
        await runtime.overruleSandboxDenial(identity),
        false,
        prompt,
      );
      assert.equal(
        messages().filter(
          (m) => m.method === "thread/approveGuardianDeniedAction",
        ).length,
        reason === null ? 1 : 0,
        prompt,
      );
    } finally {
      await cleanup();
    }
  }
});

test("an escalate-approval turn sends the sandbox-only granular policy and reviewer user; other turns are unchanged", async () => {
  const { root, runtime, messages, cleanup } = escalationFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "plain", undefined, escalationPolicy),
      3000,
    );
    await bounded(runtime.startTurn("thread-1", root, "plain"), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "plain", undefined, {
        ...escalationPolicy,
        access: "read-only",
      }),
      3000,
    );
    await bounded(
      runtime.startTurn("thread-1", root, "plain", undefined, {
        ...escalationPolicy,
        skipSandbox: true,
      }),
      3000,
    );
    const turns = messages()
      .filter((m) => m.method === "turn/start")
      .map((m) => m.params as Record<string, unknown>);
    assert.deepEqual(turns[0]?.approvalPolicy, {
      granular: {
        sandbox_approval: true,
        rules: false,
        mcp_elicitations: false,
        skill_approval: false,
        request_permissions: false,
      },
    });
    assert.equal(turns[0]?.approvalsReviewer, "user");
    assert.deepEqual(turns[0]?.sandboxPolicy, executionPolicy(root));
    // Strict, read-only and unsandboxed turns keep approval never and send no reviewer.
    for (const turn of turns.slice(1)) {
      assert.equal(turn.approvalPolicy, "never");
      assert.equal(Object.hasOwn(turn, "approvalsReviewer"), false);
    }
    assert.deepEqual(turns[1]?.sandboxPolicy, executionPolicy(root));
    assert.deepEqual(turns[2]?.sandboxPolicy, {
      type: "readOnly",
      networkAccess: false,
    });
    assert.deepEqual(turns[3]?.sandboxPolicy, { type: "dangerFullAccess" });
  } finally {
    await cleanup();
  }
});

test("a resume accepts the persisted sandbox-only policy and refuses any other", async () => {
  const { root, runtime, cleanup } = escalationFakeRuntime();
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn("thread-1", root, "plain", undefined, escalationPolicy),
      3000,
    );
    await bounded(runtime.resumeThread("thread-1", []), 3000);
    await bounded(runtime.startTurn("thread-1", root, "corrupt-policy"), 3000);
    await assert.rejects(bounded(runtime.resumeThread("thread-1", []), 3000));
  } finally {
    await cleanup();
  }
});

test("an escalate-approval turn hands its command approval to the listener, and the reply is accept or decline once", async () => {
  const { root, runtime, messages, replies, cleanup } = escalationFakeRuntime();
  const events: Array<Record<string, unknown>> = [];
  const unexpected: unknown[] = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxEscalation((event) => {
    events.push(event as unknown as Record<string, unknown>);
    return true;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    const turnId = await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 1);
    const requested = events[0] as {
      kind: string;
      identity: Parameters<CodexRuntime["replySandboxEscalation"]>[0];
      command: string;
      cwd: string;
      reason: string;
    };
    assert.equal(requested.kind, "requested");
    assert.equal(requested.command, "node chromium.mjs");
    assert.equal(requested.cwd, root);
    assert.equal(requested.reason, "needs host Chromium");
    assert.deepEqual(requested.identity, {
      requestId: "esc-1",
      runtimeGeneration: runtime.currentUserInputGeneration(),
      threadId: "thread-1",
      turnId,
      itemId: "item-1",
    });
    assert.deepEqual(replies("esc-1"), []);
    assert.equal(
      await runtime.replySandboxEscalation(requested.identity, "accept"),
      true,
    );
    assert.equal(
      await runtime.replySandboxEscalation(requested.identity, "decline"),
      false,
    );
    await eventually(() => events.length === 2);
    assert.deepEqual(replies("esc-1"), [
      { id: "esc-1", result: { decision: "accept" } },
    ]);
    // The completion carries the exit code and duration, never the output.
    assert.deepEqual(events[1], {
      kind: "completed",
      identity: requested.identity,
      exitCode: 3,
      durationMs: 1234,
    });
    assert.deepEqual(unexpected, []);
    assert.ok(
      messages().every(
        (m) =>
          !JSON.stringify(m.result ?? null).includes("acceptForSession") &&
          !JSON.stringify(m.result ?? null).includes("mendment"),
      ),
    );
  } finally {
    await cleanup();
  }
});

test("every other approval kind, and a command approval on a turn without the level, is denied as unexpected", async () => {
  const { root, runtime, replies, cleanup } = escalationFakeRuntime();
  const escalations: unknown[] = [];
  const unexpected: Array<{ method: string }> = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxEscalation((event) => {
    escalations.push(event);
    return true;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    // On an escalate-approval turn only the command approval is taken.
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "others",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => unexpected.length === 4);
    assert.deepEqual(
      unexpected.map((request) => request.method),
      [
        "item/fileChange/requestApproval",
        "item/permissions/requestApproval",
        "applyPatchApproval",
        "execCommandApproval",
      ],
    );
    assert.deepEqual(replies("file"), [
      { id: "file", result: { decision: "cancel" } },
    ]);
    assert.deepEqual(replies("perm")[0]?.error, {
      code: -32601,
      message: "cab denies unexpected server request",
    });
    assert.deepEqual(replies("patch"), [
      { id: "patch", result: { decision: "abort" } },
    ]);
    await eventually(() => escalations.length === 1);
    // On a strict turn the command approval is denied too, and never reaches the listener.
    await bounded(runtime.startTurn("thread-1", root, "others"), 3000);
    await eventually(() => unexpected.length === 9);
    assert.equal(
      unexpected[8]?.method,
      "item/commandExecution/requestApproval",
    );
    assert.deepEqual(replies("cmd").at(-1), {
      id: "cmd",
      result: { decision: "cancel" },
    });
    assert.equal(escalations.length, 1);
  } finally {
    await cleanup();
  }
});

test("an escalation the listener refuses is denied, and one left unanswered ends with its turn", async () => {
  const { root, runtime, replies, cleanup } = escalationFakeRuntime();
  const events: SandboxEscalationEvent[] = [];
  const unexpected: unknown[] = [];
  let accept = false;
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxEscalation((event) => {
    events.push(event);
    return accept;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    // The denied request's own resolution is then reported unmatched too, as for any denial.
    await eventually(() => unexpected.length >= 1);
    assert.equal(
      (unexpected[0] as { method: string }).method,
      "item/commandExecution/requestApproval",
    );
    assert.deepEqual(replies("esc-1"), [
      { id: "esc-1", result: { decision: "cancel" } },
    ]);
    accept = true;
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate-end",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 3);
    assert.deepEqual(
      events.map((event) => [
        event.kind,
        "reason" in event ? event.reason : undefined,
      ]),
      [
        ["requested", "needs host Chromium"],
        ["requested", "needs host Chromium"],
        ["ended", "Turn ended"],
      ],
    );
    const ended = events[2];
    assert.ok(ended);
    assert.equal(
      await runtime.replySandboxEscalation(ended.identity, "accept"),
      false,
    );
    assert.deepEqual(replies("esc-2"), []);
  } finally {
    await cleanup();
  }
});

test("a request retransmitted before and after its answer stays one request with one reply; one Codex settles itself ends unanswered", async () => {
  const { root, runtime, replies, cleanup } = escalationFakeRuntime();
  const events: SandboxEscalationEvent[] = [];
  const unexpected: Array<{ method: string }> = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxEscalation((event) => {
    events.push(event);
    return true;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate-twice",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(events.length, 1);
    assert.deepEqual(replies("esc-1"), []);
    const requested = events[0]!;
    assert.equal(
      await runtime.replySandboxEscalation(requested.identity, "decline"),
      true,
    );
    await eventually(() => events.length === 2);
    assert.deepEqual(replies("esc-1"), [
      { id: "esc-1", result: { decision: "decline" } },
    ]);
    // Codex's resolution of the declined request is no anomaly.
    assert.equal(unexpected.length, 0);
    // Codex settles an unanswered request itself: it ends, and cannot be answered after.
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate-settled",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 4);
    assert.deepEqual(
      events.slice(2).map((event) => event.kind),
      ["requested", "ended"],
    );
    assert.equal(
      await runtime.replySandboxEscalation(events[3]!.identity, "accept"),
      false,
    );
    // A command approval that also asks for network access is another kind and is denied.
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "network",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => unexpected.length === 1);
    assert.equal(
      unexpected[0]?.method,
      "item/commandExecution/requestApproval",
    );
    assert.deepEqual(replies("net"), [
      { id: "net", result: { decision: "cancel" } },
    ]);
    assert.equal(events.length, 4);
  } finally {
    await cleanup();
  }
});

test("Codex resolving an escalation itself, or after an interrupt, ends it once with no reply; a resolution naming no request stays unexpected", async () => {
  const { root, runtime, replies, cleanup } = escalationFakeRuntime();
  const events: SandboxEscalationEvent[] = [];
  const unexpected: Array<{ method: string; threadId?: string }> = [];
  runtime.onUnexpectedRequest((request) => unexpected.push(request));
  runtime.onSandboxEscalation((event) => {
    events.push(event);
    return true;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate-withdrawn",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 2);
    assert.deepEqual(
      events.map((event) => [
        event.kind,
        "reason" in event ? event.reason : undefined,
      ]),
      [
        ["requested", "needs host Chromium"],
        ["ended", "Resolved by the runtime before an answer"],
      ],
    );
    assert.equal(
      await runtime.replySandboxEscalation(events[1]!.identity, "accept"),
      false,
    );
    assert.deepEqual(replies("esc-1"), []);
    assert.deepEqual(unexpected, []);
    // An interrupt ends the pending escalation once; Codex's resolution of it afterwards is
    // no anomaly.
    const interrupted = await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 3);
    await bounded(runtime.interruptTurn("thread-1", interrupted), 3000);
    assert.deepEqual(
      events
        .slice(3)
        .map((event) => [
          event.kind,
          "reason" in event ? event.reason : undefined,
        ]),
      [["ended", "Turn interrupted"]],
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(events.length, 4);
    assert.deepEqual(replies("esc-2"), []);
    assert.equal(unexpected.length, 0);
    await bounded(
      runtime.startTurn("thread-1", root, "stray-resolution"),
      3000,
    );
    await eventually(() => unexpected.length === 1);
    assert.deepEqual(unexpected, [
      { method: "unmatched-native-resolution", threadId: "thread-1" },
    ]);
    assert.equal(events.length, 4);
  } finally {
    await cleanup();
  }
});

test("a lost runtime ends its unanswered escalation, which can no longer be answered", async () => {
  const { root, runtime, replies, cleanup } = escalationFakeRuntime();
  const events: SandboxEscalationEvent[] = [];
  runtime.onUnexpectedRequest(() => {});
  runtime.onSandboxEscalation((event) => {
    events.push(event);
    return true;
  });
  try {
    await bounded(runtime.start(), 3000);
    await bounded(runtime.startThread(root), 3000);
    await bounded(
      runtime.startTurn(
        "thread-1",
        root,
        "escalate-crash",
        undefined,
        escalationPolicy,
      ),
      3000,
    );
    await eventually(() => events.length === 2);
    assert.deepEqual(
      events.map((event) => [
        event.kind,
        "reason" in event ? event.reason : undefined,
      ]),
      [
        ["requested", "needs host Chromium"],
        ["ended", "Runtime lost"],
      ],
    );
    assert.equal(
      await runtime.replySandboxEscalation(events[1]!.identity, "accept"),
      false,
    );
    assert.deepEqual(replies("esc-1"), []);
  } finally {
    await cleanup();
  }
});

test("task scratch config is thread scoped and moved resume sends cwd without a turn env field", async () => {
  const runtime = newTestRuntime();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const internal = runtime as unknown as {
    request(
      method: string,
      params: Record<string, unknown>,
      beforeResolve?: (raw: unknown) => void,
    ): Promise<unknown>;
  };
  let next = 0;
  internal.request = async (method, params, beforeResolve) => {
    if (method === "mcpServerStatus/list")
      return { data: [], nextCursor: null };
    calls.push({ method, params });
    const raw =
      method === "turn/start"
        ? { turn: { id: `turn-${++next}` } }
        : {
            thread: { id: params.threadId ?? `thread-${++next}` },
            approvalPolicy: "never",
            sandbox: { type: "workspaceWrite" },
            model: "fixture",
            modelProvider: "fake",
            reasoningEffort: null,
            serviceTier: null,
          };
    beforeResolve?.(raw);
    return raw;
  };
  const a = {
    model: "model-a",
    reasoningEffort: "medium",
    scratchDirectory: "/task-a/scratch",
  };
  const b = {
    model: "model-b",
    reasoningEffort: "low",
    scratchDirectory: "/task-b/scratch",
  };
  const threadA = await runtime.startThread("/task-a", [], a);
  const threadB = await runtime.startThread("/task-b", [], b);
  await runtime.resumeThread(threadA, [], a, "/task-a");
  const moved = { ...a, scratchDirectory: "/task-a-new/scratch" };
  await runtime.resumeThread(threadA, [], moved, "/task-a-new");
  const requests = calls.filter((call) => call.method !== "turn/start");
  assert.equal(requests.length, 4);
  for (const [index, root] of [
    "/task-a",
    "/task-b",
    "/task-a",
    "/task-a-new",
  ].entries()) {
    const params = requests[index]!.params;
    assert.equal(params.cwd, root);
    assert.equal(params.approvalPolicy, "never");
    assert.equal(params.sandbox, "workspace-write");
    assert.deepEqual(
      (params.config as Record<string, unknown>)[
        "shell_environment_policy.set"
      ],
      { CAB_SCRATCH_DIR: `${root}/scratch`, TMPDIR: `${root}/scratch` },
    );
  }
  assert.equal(
    (requests[0]!.params.config as Record<string, unknown>)
      .model_reasoning_effort,
    "medium",
  );
  const before = calls.length;
  await assert.rejects(
    runtime.startThread("/task-a", [], {
      ...a,
      scratchDirectory: "/task-b/scratch",
    }),
    /exact task/,
  );
  await assert.rejects(
    runtime.resumeThread(
      threadB,
      [],
      { ...b, scratchDirectory: "" },
      "/task-b",
    ),
    /exact task/,
  );
  assert.equal(calls.length, before);
  await runtime.startTurn(threadA, "/task-a-new", "fixture", moved);
  const turn = calls.find((call) => call.method === "turn/start")!.params;
  assert.equal("env" in turn, false);
  assert.equal(turn.cwd, "/task-a-new");
  assert.equal(turn.model, "model-a");
  assert.equal(turn.effort, "medium");
  await runtime.stop();
});
