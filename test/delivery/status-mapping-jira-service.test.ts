import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  type DeliveryActionRecord,
  type PrDeliveryObservation,
  isServiceDeliveryCaller,
} from "../../src/core/delivery.js";
import type { z } from "zod";
import type { jiraReadinessSchema } from "../../src/core/github-source-contracts.js";
import type { StatusMapping } from "../../src/core/status-mapping-contracts.js";
import { statusMappingActionNote } from "../../src/operator/status-mapping-copy.js";
import type { CodeHostDeliveryProvider } from "../../src/standalone/code-host.js";
import type {
  Runtime,
  RuntimeToolCall,
  RuntimeToolResult,
} from "../../src/standalone/codex.js";
import { StandaloneService } from "../../src/standalone/service.js";
import { jiraIssue, json } from "../fixtures/fake-jira.js";
import {
  fakeJiraIssue,
  issueId,
  otherAccountId,
  target,
} from "../fixtures/fake-jira-issue.js";
import { databaseOf, startedOf } from "../fixtures/service-internals.js";
import { tmpdir } from "../fixtures/temp.js";

type JiraReadiness = z.output<typeof jiraReadinessSchema>;
const site = "example.atlassian.net";
const names = {
  site: "FIXTURE_JIRA_SITE",
  email: "FIXTURE_JIRA_EMAIL",
  token: "FIXTURE_JIRA_TOKEN",
};
const values = {
  site: `https://${site}`,
  email: "cab@example.test",
  token: "jira-token-canary-1321",
};
const TODO = "1",
  PROGRESS = "3",
  REVIEW = "4",
  DONE = "9";
const transition = (id: string, name: string, category: string) => ({
  id: `t${id}`,
  to: { id, name, category },
});

const mapping = (
  events: Partial<Extract<StatusMapping, { tracker: "jira" }>["events"]> = {},
): StatusMapping => ({
  tracker: "jira",
  events: {
    turnStarted: PROGRESS,
    handedBack: REVIEW,
    held: TODO,
    done: DONE,
    ...events,
  },
});

const pr: PrDeliveryObservation = {
  repositoryId: "R1",
  nodeId: "P7",
  number: 7,
  baseRef: "main",
  headRef: "cb/change",
  headSha: "1".repeat(40),
  baseSha: "2".repeat(40),
  state: "OPEN",
  draft: false,
  merged: false,
  reviewDecision: null,
  checks: [],
  closedIssueNodeIds: [],
  mergeBlockers: [],
  allowedMethods: ["squash"],
};

/**
 * A service on a scripted Jira site with ABC-7 imported, mapped, and its lead turn started. The
 * scripted site offers a transition to every status, as a team-managed project does.
 */
async function fixture(
  t: { after: (fn: () => void | Promise<void>) => void },
  statusWriteTimeoutMs?: number,
  closedIssues: "skip" | "done" = "skip",
  handedBackTarget = REVIEW,
  /** Replaces the default rule: Ready while the status is open and labelled `ready`. */
  readiness?: JiraReadiness,
) {
  for (const key of Object.keys(names) as (keyof typeof names)[]) {
    const previous = process.env[names[key]];
    t.after(() => {
      if (previous === undefined) delete process.env[names[key]];
      else process.env[names[key]] = previous;
    });
    process.env[names[key]] = values[key];
  }
  const jira = fakeJiraIssue();
  jira.state.transitions = [
    transition(TODO, "To Do", "new"),
    transition(PROGRESS, "In Progress", "indeterminate"),
    transition(REVIEW, "In Review", "indeterminate"),
    transition(DONE, "Done", "done"),
  ];
  let hold: Promise<void> | undefined;
  let postReached: (() => void) | undefined;
  /** A search that has not caught up with a change: it answers this status instead of the live one. */
  let lagging: typeof jira.state.status | undefined;
  /** The single-select custom field a rule may read: a value, null for empty, undefined for not returned. */
  let select: { id: string; value: string } | null | undefined =
    readiness?.conditions.some((c) => c.kind === "select-field")
      ? { id: "A", value: "A" }
      : undefined;
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/jql/parse")) return json({ queries: [{ query: "q" }] });
    if (path.endsWith("/search/jql")) {
      const status = lagging ?? jira.state.status;
      return json({
        issues: [
          jiraIssue(7, {
            done: status.category === "done",
            status: { id: status.id, name: status.name },
            fields: {
              labels: jira.state.labels,
              ...(select === undefined ? {} : { customfield_10001: select }),
            },
          }),
        ],
      });
    }
    if (hold && init?.method === "POST" && path.endsWith("/transitions")) {
      postReached?.();
      await hold;
    }
    return jira.fetcher(input, init);
  };
  const root = mkdtempSync(join(tmpdir(), "cab-jira-status-"));
  const dataDir = join(root, "data");
  let started = false;
  let sequence = 0;
  let waiter: (() => void) | undefined;
  const turns: { threadId: string; turnId: string }[] = [];
  let tool: ((call: RuntimeToolCall) => Promise<RuntimeToolResult>) | undefined;
  const runtime: Runtime = {
    async start() {
      started = true;
    },
    async stop() {
      started = false;
      waiter?.();
    },
    onUnexpectedRequest() {},
    onToolCall(handler) {
      tool = handler;
    },
    async startThread() {
      return `thread-${++sequence}`;
    },
    async resumeThread() {},
    async startTurn(threadId) {
      const turnId = `turn-${++sequence}`;
      turns.push({ threadId, turnId });
      return turnId;
    },
    async interruptTurn() {
      waiter?.();
    },
    async waitForTurn() {
      await new Promise<void>((resolve) => {
        waiter = resolve;
        if (!started) resolve();
      });
      return "completed";
    },
  };
  let served = pr;
  const codeHost = {
    inspectPr: async () => served,
  } as unknown as CodeHostDeliveryProvider;
  const make = () =>
    new StandaloneService(dataDir, () => runtime, undefined, {
      runtimeHarnesses: ["codex"],
      power: { enabled: false },
      delivery: {
        providerFactories: { github: () => codeHost },
        ...(statusWriteTimeoutMs ? { statusWriteTimeoutMs } : {}),
      },
      issueTrackers: { jiraFetcher: fetcher, intervalMs: 3_600_000 },
    });
  const f = { service: make() } as {
    service: StandaloneService;
  } & Record<string, never>;
  t.after(async () => {
    started = false;
    waiter?.();
    await f.service.stop().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  await f.service.start();
  const domain = () => f.service.domain();
  const projectId = randomUUID();
  const profileId = randomUUID();
  domain().execute({
    type: "profile.create",
    actor: "operator",
    key: randomUUID(),
    profileId,
    name: "Lead",
    instructions: "Lead",
    capabilities: "work",
  });
  domain().execute({
    type: "project.create",
    actor: "operator",
    key: randomUUID(),
    projectId,
    name: "Alpha",
    leadProfileId: profileId,
  });
  domain().execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    instructions: "Deliver the scoped task.",
  });
  domain().execute({
    type: "issue-tracker-credential.configure",
    actor: "operator",
    key: randomUUID(),
    issueTracker: "jira",
    instance: site,
    credential: {
      siteRef: `env:${names.site}`,
      emailRef: `env:${names.email}`,
      tokenRef: `env:${names.token}`,
    },
  });
  domain().execute({
    type: "jira.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    instance: site,
    closedIssues,
    selections: [{ id: "S-1", kind: "jql", jql: "project = ABC" }],
    readiness: readiness ?? {
      mode: "all",
      conditions: [
        {
          kind: "status",
          operator: "in",
          statusIds: [
            TODO,
            PROGRESS,
            REVIEW,
            ...(handedBackTarget === DONE ? [DONE] : []),
          ],
        },
        { kind: "label", operator: "has", name: "ready" },
      ],
    },
  });
  await f.service.refreshGitHub();
  const taskId = String(
    f.service
      .githubSources()
      .forTracker({ provider: "jira", instance: site })
      .issue(issueId)?.taskId,
  );
  domain().execute({
    type: "delivery.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    mode: "reviewable-pr",
    credentialRef: null,
    grants: [
      ...(["issue.comment", "issue.close"] as const).map((action) => ({
        action,
        repositoryId: target.repositoryId,
        mode: "allow" as const,
      })),
      // Keeps the registered PR on guarded delivery, whose settlement these tests follow.
      { action: "pr.create", repositoryId: "R1", mode: "allow" },
    ],
    requiredChecks: [],
  });
  domain().execute({
    type: "status-mapping.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 1,
    mapping: mapping({ handedBack: handedBackTarget }),
  });
  await f.service.provisionTask(taskId);
  domain().execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId,
    expectedVersion: 2,
    paused: false,
  });
  const deadline = Date.now() + 5000;
  while (
    !turns[0] ||
    !f.service
      .list()
      .some((i) => i.turnId === turns[0]?.turnId && i.state === "running")
  ) {
    if (Date.now() > deadline) throw new Error("Bound turn did not start");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const turn = turns.at(-1);
    assert.ok(turn && tool);
    return tool({
      threadId: turn.threadId,
      turnId: turn.turnId,
      callId: randomUUID(),
      tool: name,
      arguments: args,
    });
  };
  const writes = (): DeliveryActionRecord[] =>
    f.service
      .delivery()
      .actions(taskId)
      .filter((a) => isServiceDeliveryCaller(a.binding));
  /** The status IDs transition POSTs were sent for, in order. */
  const posted = () =>
    jira.requests.flatMap((r) =>
      r.method === "POST" && r.url.pathname.endsWith("/transitions")
        ? [
            jira.state.transitions.find(
              (x) =>
                x.id ===
                (r.body as { transition: { id: string } }).transition.id,
            )?.to.id,
          ]
        : [],
    );
  return {
    jira,
    taskId,
    projectId,
    call,
    writes,
    posted,
    get service() {
      return f.service;
    },
    domain,
    lagSearch: (value: typeof lagging) => {
      lagging = value;
    },
    setSelect: (value: typeof select) => {
      select = value;
    },
    /** Ends the running lead turn and waits until the service records it completed. */
    endTurn: async () => {
      const ended = turns.at(-1);
      waiter?.();
      const until = Date.now() + 5000;
      while (
        !f.service
          .list()
          .some((i) => i.turnId === ended?.turnId && i.state === "completed")
      ) {
        if (Date.now() > until) throw new Error("Turn did not end");
        await later();
      }
    },
    /** Waits for the turn after `count` turns to run. */
    nextTurn: async (count: number) => {
      const until = Date.now() + 5000;
      while (
        !turns[count] ||
        !f.service
          .list()
          .some(
            (i) => i.turnId === turns[count]?.turnId && i.state === "running",
          )
      ) {
        if (Date.now() > until) throw new Error("Next turn did not start");
        await later();
      }
    },
    /** The operator accepts the registered PR at the task's current version. */
    settle: () =>
      f.service.settleHandback({
        actor: "operator",
        key: randomUUID(),
        taskId,
        expectedTaskVersion: Number(domain().task(taskId).version),
        expectedDeliveryRevision:
          f.service.delivery().delivery(taskId)?.revision ?? 0,
        expectedPolicyVersion: f.service.delivery().configuration(projectId)
          .version,
        repositoryId: "R1",
        prNumber: 7,
        expectedPrNodeId: "P7",
        expectedHeadSha: pr.headSha,
        decision: "accepted",
      }),
    close: () =>
      call("cab_external_action", {
        operationId: randomUUID(),
        action: { kind: "issue.close", target, reviewedResultIds: [] },
      }),
    blockers: () =>
      f.service
        .delivery()
        .completionBlockers(taskId, Number(domain().task(taskId).version)),
    postBarrier: () =>
      new Promise<void>((resolve) => {
        postReached = resolve;
      }),
    holdPosts: (value: Promise<void> | undefined) => {
      hold = value;
    },
    run: () => f.service.runStatusMapping(),
    /** The registered PR closes unmerged; the next refresh observes it. */
    closePr: () => {
      served = { ...pr, state: "CLOSED" };
    },
    registerPr: async () =>
      assert.equal(
        (
          await call("cab_register_pr", {
            repositoryId: "R1",
            prNumber: 7,
            expectedPrNodeId: "P7",
            expectedHeadSha: pr.headSha,
          })
        ).success,
        true,
      ),
    stop: () =>
      f.service.controlTask({
        type: "task.stop",
        key: randomUUID(),
        taskId,
      }),
    resume: () =>
      f.service.controlTask({
        type: "task.resume",
        key: randomUUID(),
        taskId,
      }),
    finish: () =>
      domain().execute({
        type: "task.configure",
        actor: "operator",
        key: randomUUID(),
        projectId,
        taskId,
        expectedVersion: Number(domain().task(taskId).version),
        state: "done",
      }),
    restart: async () => {
      started = false;
      waiter?.();
      await f.service.stop();
      f.service = make();
      await f.service.start();
    },
  };
}
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

test("each event is written once per transition as one transition POST and confirmed by readback", async (t) => {
  const f = await fixture(t);
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  assert.equal(f.jira.state.status.id, PROGRESS);
  assert.equal(f.writes()[0]?.state, "confirmed-success");
  // Nothing changed, so a second pass writes nothing.
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);

  await f.registerPr();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);

  // Stopped: held. The mapped status is To Do, which readiness still accepts.
  await f.stop();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW, TODO]);
  // Resumed, the task re-enters an earlier event: a new transition writes again.
  await f.resume();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW, TODO, REVIEW]);
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW, TODO, REVIEW]);

  f.finish();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW, TODO, REVIEW, DONE]);
  assert.ok(f.writes().every((w) => w.state === "confirmed-success"));
  assert.deepEqual(
    f
      .writes()
      .map((w) => isServiceDeliveryCaller(w.binding) && w.binding.event),
    ["turnStarted", "handedBack", "held", "handedBack", "done"],
  );
  assert.deepEqual(
    f.writes().map((w) => w.request.action.kind),
    Array(5).fill("issue.status"),
  );
});

test("a Jira mapping saves and writes with an empty delivery policy", async (t) => {
  const f = await fixture(t);
  f.domain().execute({
    type: "delivery.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: f.projectId,
    expectedVersion: f.service.delivery().configuration(f.projectId).version,
    mode: "reviewable-pr",
    credentialRef: null,
    grants: [],
    requiredChecks: [],
  });
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  assert.equal(f.writes()[0]?.state, "confirmed-success");
});

test("a status that moved in Jira since cab last saw it skips the write and shows on the task; a refresh while Ready re-bases the next write", async (t) => {
  const f = await fixture(t);
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  // A person moved the issue; no source read has seen it yet.
  f.jira.state.status = { id: TODO, name: "To Do", category: "new" };
  await f.registerPr();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  const skipped = f.writes()[1];
  assert.equal(skipped?.state, "confirmed-failure");
  assert.equal(skipped?.observation?.reason, "provider-issue-status-changed");
  assert.equal(
    statusMappingActionNote(skipped?.observation?.reason ?? null),
    "Skipped: the status changed in Jira since cab last saw it.",
  );
  // The transition is spent: the skipped write is not retried.
  await f.run();
  assert.equal(f.writes().length, 2);

  // A refresh while Ready observes the move; the next event writes against it.
  await later();
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 1);
  await f.stop();
  await f.run();
  // Held maps to To Do, which the issue is already in.
  assert.equal(
    f.writes()[2]?.observation?.reason,
    "provider-issue-status-current",
  );
  assert.deepEqual(f.posted(), [PROGRESS]);
});

test("a refresh while Ready makes the newly observed status the next write's expectation", async (t) => {
  const f = await fixture(t);
  await f.run();
  f.jira.state.status = { id: TODO, name: "To Do", category: "new" };
  await later();
  await f.service.refreshGitHub();
  await f.registerPr();
  await f.run();
  // Expected is the observed To Do, so the write is sent rather than skipped as changed.
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
  assert.equal(f.writes()[1]?.state, "confirmed-success");
});

test("Done after the issue was closed by cab's own transition is a recorded no-op, not a second POST", async (t) => {
  const f = await fixture(t);
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  // The closure moved the issue to Done; the next source read observes it closed.
  f.jira.state.status = { id: DONE, name: "Done", category: "done" };
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 0);
  f.finish();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  assert.equal(f.writes()[1]?.state, "confirmed-failure");
  assert.equal(
    f.writes()[1]?.observation?.reason,
    "provider-issue-status-current",
  );
  await f.run();
  assert.equal(f.writes().length, 2);
});

test("a done task that is not Ready while its issue is open, or was first seen done, writes nothing", async (t) => {
  const f = await fixture(t);
  await f.run();
  // A person moved it outside the rule while the issue stays open.
  f.jira.state.status = { id: "10", name: "Won't do", category: "new" };
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 0);
  f.finish();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  assert.equal(f.writes().length, 1);

  const g = await fixture(t);
  await g.run();
  assert.deepEqual(g.posted(), [PROGRESS]);
  // First seen done and closed: not worked on under the mapping.
  startedOf(g.service).statusMappings.forget(g.projectId);
  databaseOf(g.service).exec(
    "UPDATE domain_tasks SET state='done', ready=0; UPDATE external_items SET observedState='closed'",
  );
  await g.run();
  await g.run();
  assert.equal(g.writes().length, 1);
  assert.deepEqual(g.posted(), [PROGRESS]);
});

async function hungPost(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t, 200);
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS]);
  let release = () => {};
  f.holdPosts(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  t.after(() => release());
  await f.registerPr();
  return { f, release };
}

test("a transition POST that hangs past the limit is unproved, and the task's own comment still settles meanwhile", async (t) => {
  const { f, release } = await hungPost(t);
  const run = f.run();
  const deadline = Date.now() + 3000;
  while (f.writes().length < 2) {
    assert.ok(Date.now() < deadline, "the status write was never prepared");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const comment = await f.call("cab_external_action", {
    operationId: randomUUID(),
    action: {
      kind: "issue.comment",
      target,
      body: "While the status write hangs",
    },
  });
  assert.equal(comment.success, true, comment.text);
  await run;
  // Given up before it was proved: unproved, never held, and the POST was received once.
  assert.equal(f.writes()[1]?.state, "uncertain");
  assert.deepEqual(
    f
      .domain()
      .admission(f.taskId)
      .reasons.filter((r) => r.startsWith("external-action-")),
    [],
  );
  assert.deepEqual(f.service.delivery().actionBlockers(f.taskId), []);
  assert.deepEqual(
    f.service
      .delivery()
      .completionBlockers(f.taskId)
      .filter((r) => r.startsWith("external-action-")),
    [],
  );
  release();
});

test("an unproved transition is never resent after a restart; a newer event writes, and the older record is not inspected again", async (t) => {
  const f = await fixture(t);
  await f.run();
  await f.registerPr();
  f.jira.state.fail["POST transitions"] = { status: 503 };
  await f.run();
  assert.equal(f.writes()[1]?.state, "uncertain");
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
  f.jira.state.fail["POST transitions"] = {};
  delete f.jira.state.fail["POST transitions"];

  await f.restart();
  await f.run();
  // Same event, same operation: nothing is sent again.
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
  assert.equal(f.writes().length, 2);

  // A newer event writes (the issue never moved, so the expectation holds).
  await f.stop();
  await f.run();
  assert.equal(f.writes()[2]?.state, "confirmed-success");
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW, TODO]);
  // Were the older record inspected, a status of In Review would prove it.
  f.jira.state.status = {
    id: REVIEW,
    name: "In Review",
    category: "indeterminate",
  };
  await startedOf(f.service).deliveryCoordinator.reconcile();
  assert.equal(f.writes()[1]?.state, "uncertain");
});

test("status-write records never block actions or hold admission and completion", async (t) => {
  const f = await fixture(t);
  await f.run();
  await f.registerPr();
  f.jira.state.fail["POST transitions"] = { status: 503 };
  await f.run();
  assert.equal(f.writes()[1]?.state, "uncertain");
  assert.deepEqual(
    f
      .domain()
      .admission(f.taskId)
      .reasons.filter((r) => r.startsWith("external-action-")),
    [],
  );
  assert.deepEqual(f.service.delivery().actionBlockers(f.taskId), []);
  assert.deepEqual(
    f.service
      .delivery()
      .completionBlockers(f.taskId)
      .filter((r) => r.startsWith("external-action-")),
    [],
  );
});

test("a task can be Ready while blocked: it is written as held, and readiness is untouched", async (t) => {
  const f = await fixture(t);
  await f.run();
  databaseOf(f.service).exec(
    "UPDATE domain_tasks SET importedBlockers='blocked'",
  );
  assert.equal(f.domain().task(f.taskId).ready, 1);
  await f.run();
  const held = f.writes()[1];
  assert.ok(held && isServiceDeliveryCaller(held.binding));
  assert.equal(held.binding.event, "held");
  assert.equal(held.state, "confirmed-success");
  assert.deepEqual(f.posted(), [PROGRESS, TODO]);
  assert.equal(f.domain().task(f.taskId).ready, 1);
});

/** Registers the PR, lets the mapped status writes land, then has the operator settle it once. */
async function settledPr(
  t: Parameters<typeof fixture>[0],
  readiness?: JiraReadiness,
  labels?: string[],
) {
  const f = await fixture(t, undefined, "skip", REVIEW, readiness);
  if (labels) {
    f.jira.state.labels = labels;
    await f.service.refreshGitHub();
  }
  await f.registerPr();
  await f.run();
  await f.endTurn();
  await f.run();
  // The mapped writes are source changes too: let a read observe them before settling.
  await f.service.refreshGitHub();
  await f.settle();
  await f.nextTurn(1);
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
  return f;
}
const settleThenClose = (t: Parameters<typeof fixture>[0]) => settledPr(t);
const awaitingSettlement = "reviewable-pr-awaiting-current-settlement";

test("a settlement survives cab's own confirmed close of a Jira issue and completes without settling again", async (t) => {
  const f = await settleThenClose(t);
  const closed = await f.close();
  assert.equal(closed.success, true, closed.text);
  await f.service.refreshGitHub();
  assert.equal(f.jira.state.status.id, DONE);
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
  // The closure-hold notice starts the lead's next turn, where it requests completion.
  await f.endTurn();
  await f.nextTurn(2);
  assert.equal(
    (await f.call("cab_request_completion", { reviewedResultIds: [] })).success,
    true,
  );
  await f.endTurn();
  const until = Date.now() + 5000;
  while (f.domain().task(f.taskId).state !== "done") {
    if (Date.now() > until) throw new Error("Task did not complete");
    await later();
  }
});

test("a Jira settlement does not survive a readiness label lost in the closure read", async (t) => {
  const f = await settleThenClose(t);
  // The label goes with the close, so the closure read lacks it.
  f.jira.state.labels = [];
  assert.equal((await f.close()).success, true);
  await f.service.refreshGitHub();
  assert.ok(f.blockers().includes(awaitingSettlement));
});

test("a Jira settlement does not survive a person's move to Done without a cab close", async (t) => {
  const f = await settleThenClose(t);
  f.jira.state.writer = otherAccountId;
  f.jira.state.status = { id: DONE, name: "Done", category: "done" };
  f.jira.state.history.push({
    id: "700",
    accountId: otherAccountId,
    items: [{ field: "status", to: DONE }],
  });
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 0);
  assert.ok(f.blockers().includes(awaitingSettlement));
});

test("a Jira settlement waits out a search that lags the close, then needs no new settlement", async (t) => {
  const f = await settleThenClose(t);
  const before = f.jira.state.status;
  f.lagSearch(before);
  assert.equal((await f.close()).success, true);
  await f.service.refreshGitHub();
  assert.ok(f.blockers().includes(awaitingSettlement));
  f.lagSearch(undefined);
  await f.service.refreshGitHub();
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
});

const closureStore = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.service.githubSources().forTracker({ provider: "jira", instance: site });

for (const current of [false, true])
  test(`external Done before status preflight records current=${current}, without POST or premature completion`, async (t) => {
    const f = await fixture(t, undefined, "done", current ? DONE : REVIEW);
    await f.run();
    f.jira.state.status = { id: DONE, name: "Done", category: "done" };
    await f.registerPr();
    await f.run();
    assert.deepEqual(f.posted(), [PROGRESS]);
    assert.equal(
      f.writes()[1]?.observation?.reason,
      current
        ? "provider-issue-status-current"
        : "provider-issue-status-changed",
    );
    await f.service.refreshGitHub();
    assert.equal(f.domain().task(f.taskId).state, "open");
    assert.equal(closureStore(f).hold(issueId)?.reason, "closed");
    // A delivered result is not runtime terminal settlement.
    const result = await f.call("cab_report_result", { summary: "Work done" });
    assert.equal(result.success, true, result.text);
    await f.service.refreshGitHub();
    assert.equal(f.domain().task(f.taskId).state, "open");
    await f.endTurn();
    await f.service.refreshGitHub();
    // Provider closure waits for the open registered PR.
    assert.equal(f.domain().task(f.taskId).state, "open");
    f.closePr();
    await f.service.refreshGitHub();
    assert.equal(f.domain().task(f.taskId).state, "done");
    assert.ok(closureStore(f).providerCompletion(f.taskId));
  });

for (const finalDone of [false, true])
  test(`external Done after preflight permits one racing POST and converges to final Done=${finalDone}`, async (t) => {
    const f = await fixture(t, undefined, "done");
    await f.run();
    let release = () => {};
    f.holdPosts(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    t.after(() => release());
    const reached = f.postBarrier();
    await f.registerPr();
    const run = f.run();
    await reached;
    assert.ok(
      f.jira.requests.some(
        (r) => r.url.pathname.endsWith("/transitions") && r.method === "GET",
      ),
    );
    assert.deepEqual(f.posted(), [PROGRESS]);
    f.jira.state.status = { id: DONE, name: "Done", category: "done" };
    if (finalDone) f.jira.state.fail["POST transitions"] = { status: 400 };
    assert.equal(f.domain().task(f.taskId).state, "open");
    release();
    await run;
    f.holdPosts(undefined);
    assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
    await f.run();
    assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
    assert.equal(f.writes()[1]?.request.action.kind, "issue.status");
    assert.equal(f.writes()[1]?.observation?.receipt?.issueClosed, undefined);
    assert.equal(
      f.service.delivery().ownClosureOperation(f.taskId, issueId),
      undefined,
    );
    assert.equal(closureStore(f).providerCompletion(f.taskId), undefined);
    await f.endTurn();
    await f.service.refreshGitHub();
    assert.equal(f.domain().task(f.taskId).state, "open");
    f.closePr();
    await f.service.refreshGitHub();
    assert.equal(f.domain().task(f.taskId).state, finalDone ? "done" : "open");
    assert.equal(
      Boolean(closureStore(f).providerCompletion(f.taskId)),
      finalDone,
    );
  });

test("uncertain status POST remains non-holding and is not resent across restart with external closure", async (t) => {
  const f = await fixture(t, undefined, "done");
  await f.run();
  await f.registerPr();
  f.jira.state.fail["POST transitions"] = { apply: true };
  await f.run();
  assert.equal(f.writes()[1]?.state, "uncertain");
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
  await f.endTurn();
  f.jira.state.status = { id: DONE, name: "Done", category: "done" };
  delete f.jira.state.fail["POST transitions"];
  await f.restart();
  await f.run();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
  assert.equal(f.writes()[1]?.state, "uncertain");
  assert.equal(f.domain().task(f.taskId).state, "open");
  f.closePr();
  await f.service.refreshGitHub();
  assert.deepEqual(f.posted(), [PROGRESS, REVIEW]);
  assert.equal(f.domain().task(f.taskId).state, "done");
  assert.ok(closureStore(f).providerCompletion(f.taskId));
});

test("confirmed own Jira closure stays distinct until a later pinned event supersedes it", async (t) => {
  const f = await fixture(t, undefined, "done");
  assert.equal((await f.close()).success, true);
  await f.service.refreshGitHub();
  assert.equal(closureStore(f).providerCompletion(f.taskId), undefined);
  f.jira.state.history.push({
    id: "999",
    accountId: otherAccountId,
    items: [{ field: "status", to: DONE }],
  });
  await f.service.refreshGitHub();
  assert.equal(
    f.service.delivery().ownClosureOperation(f.taskId, issueId),
    undefined,
  );
  assert.equal(closureStore(f).hold(issueId)?.reason, "closed");
  assert.equal(f.domain().task(f.taskId).state, "open");
  assert.equal(closureStore(f).providerCompletion(f.taskId), undefined);
  assert.equal(
    (await f.call("cab_report_result", { summary: "Safe stop" })).success,
    true,
  );
  await f.endTurn();
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).state, "done");
  assert.ok(closureStore(f).providerCompletion(f.taskId));
});

const receiptCount = (f: Awaited<ReturnType<typeof fixture>>) =>
  Number(
    (
      databaseOf(f.service)
        .prepare("SELECT COUNT(*) AS n FROM delivery_settlement_receipts")
        .get() as { n: number }
    ).n,
  );
const FIELD = "customfield_10001";
const selectRule: JiraReadiness = {
  mode: "all",
  conditions: [
    { kind: "label", operator: "has", name: "ready" },
    {
      kind: "select-field",
      fieldId: FIELD,
      operator: "in",
      optionIds: ["A", "B"],
    },
  ],
};
const labelRule: JiraReadiness = {
  mode: "any",
  conditions: [
    { kind: "label", operator: "has", name: "ready" },
    { kind: "label", operator: "has", name: "approved" },
  ],
};

test("a close with no other change completes a Jira issue on one settlement", async (t) => {
  const f = await settleThenClose(t);
  assert.equal(receiptCount(f), 1);
  assert.equal((await f.close()).success, true);
  await f.service.refreshGitHub();
  assert.equal(f.jira.state.status.id, DONE);
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
  assert.equal(receiptCount(f), 1);
});

test("a person's move between two Ready statuses ends the Jira settlement without moving Ready", async (t) => {
  const f = await settleThenClose(t);
  const version = Number(f.domain().task(f.taskId).version);
  const other = f.jira.state.status.id === PROGRESS ? TODO : PROGRESS;
  f.jira.state.status = { id: other, name: "Other", category: "indeterminate" };
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 1);
  assert.equal(Number(f.domain().task(f.taskId).version), version);
  assert.ok(f.blockers().includes(awaitingSettlement));
});

test("a Jira close to a Done other than the one the close moved to ends the settlement", async (t) => {
  const f = await settleThenClose(t);
  assert.equal((await f.close()).success, true);
  f.jira.state.status = { id: "10", name: "Closed", category: "done" };
  await f.service.refreshGitHub();
  assert.ok(f.blockers().includes(awaitingSettlement));
});

test("a Jira select field moved between two Ready options ends the settlement, and an unread one cannot be settled against", async (t) => {
  const f = await fixture(t, undefined, "skip", REVIEW, selectRule);
  await f.registerPr();
  await f.endTurn();
  // A read that returns no field cannot be settled against.
  f.setSelect(undefined);
  await f.service.refreshGitHub();
  await assert.rejects(() => f.settle(), /not fully observed/);
  f.setSelect({ id: "A", value: "A" });
  await f.service.refreshGitHub();
  await f.settle();
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
  // A renamed option is not a change.
  f.setSelect({ id: "A", value: "A (renamed)" });
  await f.service.refreshGitHub();
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
  const version = Number(f.domain().task(f.taskId).version);
  // A -> B satisfies the rule as A did, and still ends the settlement.
  f.setSelect({ id: "B", value: "B" });
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 1);
  assert.equal(Number(f.domain().task(f.taskId).version), version);
  assert.ok(f.blockers().includes(awaitingSettlement));
  f.setSelect({ id: "A", value: "A" });
  await f.service.refreshGitHub();
  assert.ok(f.blockers().includes(awaitingSettlement));
});

test("a Jira label removed while another still satisfies the rule ends the settlement", async (t) => {
  const f = await settledPr(t, labelRule, ["ready", "approved"]);
  // Case, order and unrelated labels are not inputs.
  f.jira.state.labels = ["Approved", "chore", "READY"];
  await f.service.refreshGitHub();
  assert.ok(!f.blockers().includes(awaitingSettlement), String(f.blockers()));
  f.jira.state.labels = ["approved", "chore"];
  await f.service.refreshGitHub();
  assert.equal(f.domain().task(f.taskId).ready, 1);
  assert.ok(f.blockers().includes(awaitingSettlement));
});
