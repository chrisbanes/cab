import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  canonicalMaterial,
  DeliveryStore,
  type DeliveryCaller,
  type PrDeliveryObservation,
} from "../../src/core/delivery.js";
import { repositoryLevelGrants } from "../../src/core/delivery-levels.js";
import { DomainStore } from "../../src/core/domain.js";
import { Store } from "../../src/core/store.js";
import { DeliveryCoordinator } from "../../src/standalone/delivery.js";
import type { CodeHostDeliveryProvider } from "../../src/standalone/code-host.js";
import type { IssueTrackerWriter } from "../../src/standalone/issue-tracker.js";

test("handback settlement inspects provider-only head changes and rechecks local revisions after await", async () => {
  const db = new DatabaseSync(":memory:");
  new Store(db).ensureHost("test");
  const domain = new DomainStore(db);
  domain.migrate();
  const projectId = randomUUID(),
    taskId = randomUUID(),
    assignmentId = randomUUID();
  domain.execute({
    type: "project.create",
    key: randomUUID(),
    actor: "operator",
    projectId,
    name: "P",
    leadProfileId: null,
  });
  domain.execute({
    type: "task.create",
    key: randomUUID(),
    actor: "operator",
    projectId,
    taskId,
    title: "T",
    outcome: "O",
  });
  const caller: DeliveryCaller = {
    projectId,
    taskId,
    assignmentId,
    taskVersion: 1,
    assignmentVersion: 1,
    workId: "w",
    workRevision: 1,
    conversationRevision: 1,
  };
  const store = new DeliveryStore(db);
  store.migrate();
  let observation: PrDeliveryObservation = {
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
  let mutate: (() => void) | undefined;
  const provider: CodeHostDeliveryProvider & IssueTrackerWriter = {
    ...unusedIssueInspection,
    async inspectPr() {
      mutate?.();
      return observation;
    },
    async preflight() {
      return {};
    },
    async performAction() {
      throw new Error("unused");
    },
    async inspectAction() {
      throw new Error("unused");
    },
  };
  const feedback: string[] = [];
  const coordinator = new DeliveryCoordinator(store, {
    providerFactories: { github: () => provider },
    issueTrackerFactories: { github: () => provider },
    authorize: () => {},
    approved: () => false,
    taskVersion: () => Number(domain.task(taskId).version),
    feedback: (_task, reason) => {
      feedback.push(reason);
    },
  });
  try {
    await coordinator.registerPr(
      {
        repositoryId: "R1",
        prNumber: 7,
        expectedPrNodeId: "P7",
        expectedHeadSha: observation.headSha,
      },
      caller,
    );
    const binding = store.delivery(taskId);
    assert.ok(binding);
    const command = {
      actor: "operator" as const,
      key: randomUUID(),
      taskId,
      expectedTaskVersion: 1,
      expectedDeliveryRevision: binding.revision,
      expectedPolicyVersion: 1,
      repositoryId: "R1",
      prNumber: 7,
      expectedPrNodeId: "P7",
      expectedHeadSha: observation.headSha,
      decision: "accepted" as const,
    };
    observation = { ...observation, headSha: "3".repeat(40) };
    await assert.rejects(() => coordinator.settleHandback(command), /changed/);
    assert.equal(store.delivery(taskId)?.settlement, null);
    assert.ok(feedback.length > 0);
    const currentBinding = store.delivery(taskId);
    assert.ok(currentBinding);
    const updated = {
      ...command,
      key: randomUUID(),
      expectedDeliveryRevision: currentBinding.revision,
      expectedHeadSha: observation.headSha,
    };
    mutate = () =>
      domain.execute({
        type: "task.configure",
        actor: "operator",
        key: randomUUID(),
        projectId,
        taskId,
        expectedVersion: 1,
        outcome: "Changed",
      });
    await assert.rejects(() => coordinator.settleHandback(updated), /changed/);
    assert.equal(store.delivery(taskId)?.settlement, null);
  } finally {
    await coordinator.stop();
    db.close();
  }
});

import {
  deliveryFixture,
  fixtureProject,
  unusedIssueInspection,
} from "../fixtures/delivery-fixture.js";
import { databaseOf } from "../fixtures/service-internals.js";
for (const mode of ["reviewable-pr", "through-merge"] as const)
  test(`${mode} issue close cannot bypass the configured PR delivery boundary`, async () => {
    const f = await deliveryFixture(mode, true);
    try {
      const p = f.getPr();
      assert.equal(
        (
          await f.call("cab_register_pr", {
            repositoryId: "R1",
            prNumber: 7,
            expectedPrNodeId: "P7",
            expectedHeadSha: p.headSha,
          })
        ).success,
        true,
      );
      const result = await f.call("cab_external_action", {
        operationId: randomUUID(),
        action: {
          kind: "issue.close",
          target: { repositoryId: "R1", nodeId: "I1", number: 1 },
          reviewedResultIds: [],
        },
      });
      assert.equal(result.success, false, result.text);
      assert.equal(f.effects.length, 0);
    } finally {
      await f.close();
    }
  });
async function registerFixturePr(
  f: Awaited<ReturnType<typeof deliveryFixture>>,
) {
  assert.equal(
    (
      await f.call("cab_register_pr", {
        repositoryId: "R1",
        prNumber: 7,
        expectedPrNodeId: "P7",
        expectedHeadSha: f.getPr().headSha,
      })
    ).success,
    true,
  );
}
async function settleFixturePr(f: Awaited<ReturnType<typeof deliveryFixture>>) {
  f.turns[0]?.release();
  const deadline = Date.now() + 3000;
  while (
    !f.service
      .list()
      .some((i) => i.turnId === f.turns[0]?.turnId && i.state === "completed")
  ) {
    if (Date.now() > deadline) throw new Error("Lead did not enter PR waiting");
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const b = f.service.delivery().delivery(f.taskId);
  assert.ok(b);
  await f.service.settleHandback({
    actor: "operator",
    key: randomUUID(),
    taskId: f.taskId,
    expectedTaskVersion: Number(f.domain.task(f.taskId).version),
    expectedDeliveryRevision: b.revision,
    expectedPolicyVersion: f.service.delivery().configuration(f.projectId)
      .version,
    repositoryId: "R1",
    prNumber: 7,
    expectedPrNodeId: "P7",
    expectedHeadSha: f.getPr().headSha,
    decision: "accepted",
  });
  await f.waitTurn(1);
}
async function closeFixtureIssue(
  f: Awaited<ReturnType<typeof deliveryFixture>>,
) {
  return f.call("cab_external_action", {
    operationId: randomUUID(),
    action: {
      kind: "issue.close",
      target: { repositoryId: "R1", nodeId: "I1", number: 1 },
      reviewedResultIds: [],
    },
  });
}
test("non-code issue close remains permitted without a PR delivery binding", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    const result = await closeFixtureIssue(f);
    assert.equal(result.success, true, result.text);
    assert.deepEqual(
      f.effects.map((a) => a.kind),
      ["issue.close"],
    );
  } finally {
    await f.close();
  }
});
test("an outside head on a task branch holds issue close without a PR delivery binding", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    const store = f.service.delivery();
    store.transaction(() =>
      store.assignTaskBranchWithinTransaction(f.taskId, "R1"),
    );
    (f.service as unknown as { db: DatabaseSync }).db
      .prepare("UPDATE delivery_task_branches SET outsideHeadSha=?")
      .run("5".repeat(40));
    const result = await closeFixtureIssue(f);
    assert.equal(result.success, false, result.text);
    assert.match(result.text, /held/i);
    assert.deepEqual(f.effects, []);
  } finally {
    await f.close();
  }
});
for (const mode of ["reviewable-pr", "through-merge"] as const)
  test(`${mode} issue close passes a current settled or merged PR boundary`, async () => {
    const f = await deliveryFixture(mode, true);
    try {
      if (mode === "through-merge")
        f.setPr({ ...f.getPr(), state: "MERGED", merged: true });
      await registerFixturePr(f);
      if (mode === "reviewable-pr") await settleFixturePr(f);
      const result = await closeFixtureIssue(f);
      assert.equal(result.success, true, result.text);
      assert.deepEqual(
        f.effects.map((a) => a.kind),
        ["issue.close"],
      );
    } finally {
      await f.close();
    }
  });
for (const fault of [
  "provider-head",
  "provider-outage",
  "task-revision",
  "policy-revision",
  "delivery-revision",
  "work-revision",
] as const)
  test(`issue close holds fresh PR evidence after ${fault}`, async () => {
    const f = await deliveryFixture("reviewable-pr", true);
    try {
      await registerFixturePr(f);
      await settleFixturePr(f);
      if (fault === "provider-head")
        f.setPr({ ...f.getPr(), headSha: "3".repeat(40) });
      else if (fault === "provider-outage") f.failReads(true);
      else
        f.onInspection(async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (fault === "delivery-revision")
            f.service.delivery().transaction(() => {
              f.service.delivery().observePrWithinTransaction(f.taskId, {
                ...f.getPr(),
                headSha: "4".repeat(40),
              });
            });
          else if (fault === "work-revision") {
            f.turns[1]?.release();
            const deadline = Date.now() + 3000;
            while (
              f.service
                .list()
                .some(
                  (i) =>
                    i.turnId === f.turns[1]?.turnId && i.state === "running",
                )
            ) {
              if (Date.now() > deadline)
                throw new Error("Work did not leave running state");
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } else if (fault === "task-revision")
            f.domain.execute({
              type: "task.configure",
              actor: "operator",
              key: randomUUID(),
              taskId: f.taskId,
              projectId: f.projectId,
              expectedVersion: Number(f.domain.task(f.taskId).version),
              outcome: "Changed",
            });
          else {
            const policy = f.service.delivery().configuration(f.projectId);
            f.domain.execute({
              type: "delivery.configure",
              actor: "operator",
              key: randomUUID(),
              projectId: f.projectId,
              expectedVersion: policy.version,
              mode: policy.mode,
              credentialRef: null,
              grants: policy.grants,
              requiredChecks: [],
            });
          }
        });
      const result = await closeFixtureIssue(f);
      assert.equal(result.success, false, result.text);
      assert.equal(f.effects.length, 0);
    } finally {
      await f.close();
    }
  });
test("running retained lead performs explicit through-merge only after all existing action gates pass", async () => {
  const f = await deliveryFixture("through-merge");
  try {
    const p = f.getPr();
    assert.equal(
      (
        await f.call("cab_register_pr", {
          repositoryId: "R1",
          prNumber: 7,
          expectedPrNodeId: "P7",
          expectedHeadSha: p.headSha,
        })
      ).success,
      true,
    );
    const target = {
      repositoryId: "R1",
      number: 7,
      nodeId: "P7",
      baseRef: "main",
      headRef: "cb/change",
      expectedHeadSha: p.headSha,
    };
    f.setPr({ ...p, mergeBlockers: ["check-build-unproved"] });
    assert.equal(
      (
        await f.call("cab_external_action", {
          operationId: randomUUID(),
          action: {
            kind: "pr.merge",
            target,
            method: "squash",
            reviewedResultIds: [],
          },
        })
      ).success,
      false,
    );
    assert.equal(f.effects.length, 0);
    f.setPr(p);
    const result = await f.call("cab_external_action", {
      operationId: randomUUID(),
      action: {
        kind: "pr.merge",
        target,
        method: "squash",
        reviewedResultIds: [],
      },
    });
    assert.equal(result.success, true, result.text);
    assert.equal(f.effects.length, 1);
    assert.equal(
      f.service.delivery().delivery(f.taskId)?.observation.merged,
      true,
    );
    assert.equal(f.domain.task(f.taskId).state, "open");
  } finally {
    await f.close();
  }
});
/** A through-merge fixture with blank project instructions, its PR 7 registered, optionally at a repository level. */
async function emptyInstructionsMerge(
  level?: "merge-when-ready" | "merge-with-approval",
) {
  const f = await deliveryFixture(
    "through-merge",
    false,
    false,
    undefined,
    undefined,
    false,
    {
      instructions: "",
      ...(level ? { codeHostGrants: repositoryLevelGrants("R1", level) } : {}),
    },
  );
  assert.equal(f.domain.project(f.projectId).instructions, "");
  const p = f.getPr();
  const registered = await f.call("cab_register_pr", {
    repositoryId: "R1",
    prNumber: 7,
    expectedPrNodeId: "P7",
    expectedHeadSha: p.headSha,
  });
  assert.equal(registered.success, true, registered.text);
  const action = {
    kind: "pr.merge",
    target: {
      repositoryId: "R1",
      number: 7,
      nodeId: "P7",
      baseRef: "main",
      headRef: "cb/change",
      expectedHeadSha: p.headSha,
    },
    method: "squash",
    reviewedResultIds: [],
  };
  return { f, action };
}
for (const level of [undefined, "merge-when-ready"] as const)
  test(`empty project instructions add no merge condition (${level ?? "custom grants"})`, async () => {
    const { f, action } = await emptyInstructionsMerge(level);
    try {
      const result = await f.call("cab_external_action", {
        operationId: randomUUID(),
        action,
      });
      assert.equal(result.success, true, result.text);
      assert.equal(f.effects.length, 1);
      assert.equal(
        f.service.delivery().delivery(f.taskId)?.observation.merged,
        true,
      );
    } finally {
      await f.close();
    }
  });
test("empty project instructions merge with my approval once the operator approves", async () => {
  const { f, action } = await emptyInstructionsMerge("merge-with-approval");
  try {
    assert.equal(
      (
        await f.call("cab_external_action", {
          operationId: randomUUID(),
          action,
        })
      ).success,
      false,
    );
    assert.equal(f.effects.length, 0);
    const approval = await f.call("cab_request_approval", {
      action: action.kind,
      target: canonicalMaterial(action.target),
      material: action,
    });
    assert.equal(approval.success, true, approval.text);
    const interaction = f.service.coordinationView().readTask(f.taskId)
      .approvals[0];
    assert.ok(interaction);
    f.turns[0]?.release();
    const deadline = Date.now() + 3000;
    while (!f.service.list().some((i) => i.state === "completed")) {
      if (Date.now() > deadline) throw new Error("terminal timeout");
      await new Promise<void>((r) => setImmediate(r));
    }
    await f.service.coordinationView().decideApproval({
      taskId: f.taskId,
      key: randomUUID(),
      interactionId: interaction.interactionId,
      expectedRevision: 1,
      decision: "approved",
      action: action.kind,
      target: canonicalMaterial(action.target),
      material: action,
    });
    await f.waitTurn(1);
    const result = await f.call(
      "cab_external_action",
      {
        operationId: randomUUID(),
        action,
        approval: {
          interactionId: interaction.interactionId,
          expectedRevision: 2,
        },
      },
      1,
    );
    assert.equal(result.success, true, result.text);
    assert.equal(f.effects.length, 1);
    assert.equal(
      f.service.delivery().delivery(f.taskId)?.observation.merged,
      true,
    );
  } finally {
    await f.close();
  }
});
test("a merge held by several gates records each reason on its operation", async () => {
  const f = await deliveryFixture("through-merge");
  try {
    const p = f.getPr();
    assert.equal(
      (
        await f.call("cab_register_pr", {
          repositoryId: "R1",
          prNumber: 7,
          expectedPrNodeId: "P7",
          expectedHeadSha: p.headSha,
        })
      ).success,
      true,
    );
    const comment = {
      kind: "issue.comment",
      target: { repositoryId: "R1", number: 1, nodeId: "I1" },
      body: "Proceed?",
    };
    const question = await f.call("cab_request_approval", {
      action: comment.kind,
      target: canonicalMaterial(comment.target),
      material: comment,
    });
    assert.equal(question.success, true, question.text);
    const operationId = randomUUID();
    const result = await f.call("cab_external_action", {
      operationId,
      action: {
        kind: "pr.merge",
        target: {
          repositoryId: "R1",
          number: 7,
          nodeId: "P7",
          baseRef: "main",
          headRef: "cb/change",
          expectedHeadSha: "f".repeat(40),
        },
        method: "squash",
        reviewedResultIds: [],
      },
    });
    assert.equal(result.success, false);
    assert.equal(f.effects.length, 0);
    const refused = f.service
      .delivery()
      .actions(f.taskId)
      .find((a) => a.operationId === operationId);
    assert.equal(refused?.state, "confirmed-failure");
    assert.equal(
      refused.observation?.reason,
      "delivery-authority-stale-or-held",
    );
    assert.deepEqual(
      new Set(refused.observation?.refusalReasons),
      new Set(["open-interaction", "merge-target-not-current-delivery"]),
    );
  } finally {
    await f.close();
  }
});
test("reviewable delivery retains lead waiting and requires fresh operator settlement", async () => {
  const f = await deliveryFixture();
  try {
    const p = f.getPr();
    assert.equal(
      (
        await f.call("cab_register_pr", {
          repositoryId: "R1",
          prNumber: 7,
          expectedPrNodeId: "P7",
          expectedHeadSha: p.headSha,
        })
      ).success,
      true,
    );
    const completion = await f.call("cab_request_completion", {
      reviewedResultIds: [],
    });
    assert.equal(completion.success, false);
    assert.match(completion.text, /awaiting-current-settlement/);
    assert.equal(f.effects.length, 0);
    f.turns[0]?.release();
    const deadline = Date.now() + 3000;
    while (!f.service.list().some((i) => i.state === "completed")) {
      if (Date.now() > deadline) throw new Error("terminal not settled");
      await new Promise<void>((r) => setImmediate(r));
    }
    assert.equal(
      f.service.coordinationView().readTask(f.taskId).attention.completions
        .length,
      0,
    );
    assert.equal(f.domain.task(f.taskId).state, "open");
    const b = f.service.delivery().delivery(f.taskId);
    assert.ok(b);
    await f.service.settleHandback({
      actor: "operator",
      key: randomUUID(),
      taskId: f.taskId,
      expectedTaskVersion: Number(f.domain.task(f.taskId).version),
      expectedDeliveryRevision: b.revision,
      expectedPolicyVersion: 2,
      repositoryId: "R1",
      prNumber: 7,
      expectedPrNodeId: "P7",
      expectedHeadSha: p.headSha,
      decision: "accepted",
    });
    await f.waitTurn(1);
    assert.equal(
      (await f.call("cab_request_completion", { reviewedResultIds: [] }, 1))
        .success,
      true,
    );
    f.turns[1]?.release();
    const finishDeadline = Date.now() + 3000;
    while (f.domain.task(f.taskId).state !== "done") {
      if (Date.now() > finishDeadline)
        throw new Error(
          JSON.stringify(
            f.service.coordinationView().readTask(f.taskId).completionRequests,
          ),
        );
      await new Promise<void>((r) => setImmediate(r));
    }
    assert.equal(f.effects.length, 0);
  } finally {
    await f.close();
  }
});

import {
  GitHubSourceStore,
  type IssueSnapshot,
} from "../../src/core/github-source.js";
for (const readiness of [
  {
    mode: "any",
    conditions: [{ kind: "label", operator: "has", name: "ready" }],
  },
  null,
] as const)
  test(`only confirmed own closure continues a withdrawn open-issue selection while independent source gates remain (${readiness ? "label rule" : "no rule"})`, () => {
    const db = new DatabaseSync(":memory:");
    new Store(db).ensureHost("test");
    const domain = new DomainStore(db);
    domain.migrate();
    const sources = new GitHubSourceStore(db);
    sources.migrate();
    const projectId = randomUUID(),
      profileId = randomUUID();
    const execute = (command: object) =>
      domain.execute({
        actor: "operator",
        key: randomUUID(),
        ...command,
      } as never);
    try {
      execute({
        type: "profile.create",
        profileId,
        name: "Lead",
        instructions: "Lead",
        capabilities: "work",
      });
      execute({
        type: "project.create",
        projectId,
        name: "P",
        leadProfileId: profileId,
      });
      execute({
        type: "project.configure",
        projectId,
        expectedVersion: 1,
        paused: false,
      });
      execute({
        type: "github.configure",
        projectId,
        expectedVersion: 1,
        credentialRef: null,
        selections: [
          {
            id: "repo",
            kind: "repository",
            repositoryId: "R1",
            owner: "org",
            name: "repo",
          },
        ],
        readiness,
      });
      execute({
        type: "github.activate",
        projectId,
        selectionId: "repo",
        expectedVersion: 2,
      });
      const issue: IssueSnapshot = {
        providerInstance: "github.com",
        nodeId: "I1",
        repositoryId: "R1",
        repositoryName: "org/repo",
        number: 1,
        title: "T",
        body: "O",
        state: "open",
        labels: ["ready"],
        projectFields: [],
      };
      sources.reconcileSelection(projectId, "repo", {
        complete: true,
        issues: [issue],
        reason: null,
      });
      sources.reconcileBlockers("I1", {
        complete: true,
        blockers: [],
        reason: null,
      });
      const taskId = String(sources.issue("I1")?.taskId);
      assert.equal(domain.admission(taskId).eligible, true);
      execute({
        type: "delivery.configure",
        projectId,
        expectedVersion: 1,
        mode: "reviewable-pr",
        credentialRef: null,
        grants: [{ action: "issue.close", repositoryId: "R1", mode: "allow" }],
        requiredChecks: [],
      });
      const delivery = new DeliveryStore(db),
        operationId = randomUUID();
      delivery.prepareAction(
        {
          operationId,
          action: {
            kind: "issue.close",
            target: { repositoryId: "R1", nodeId: "I1", number: 1 },
            reviewedResultIds: [],
          },
        },
        {
          projectId,
          taskId,
          taskVersion: Number(domain.task(taskId).version),
          assignmentId: randomUUID(),
          assignmentVersion: 1,
          workId: "w",
          workRevision: 1,
          conversationRevision: 1,
        },
        false,
      );
      delivery.beginAttempt(operationId, { state: "open" });
      sources.reconcileSelection(projectId, "repo", {
        complete: true,
        issues: [{ ...issue, state: "closed" }],
        reason: null,
      });
      sources.reconcileSelection(projectId, "repo", {
        complete: true,
        issues: [],
        reason: null,
      });
      assert.ok(
        domain.admission(taskId, true).reasons.includes("source-withdrawn"),
      );
      delivery.recordObservation(operationId, {
        state: "confirmed-success",
        reason: null,
        receipt: { nodeId: "I1", issueClosed: true },
      });
      sources.recordDeliveryClosure(
        projectId,
        2,
        { ...issue, state: "closed" },
        operationId,
        null,
        null,
      );
      assert.equal(domain.admission(taskId, true).eligible, true);
      assert.ok(domain.admission(taskId).reasons.includes("task-unready"));
      assert.equal(domain.task(taskId).ready, 0);
      sources.recordDeliveryClosure(
        projectId,
        2,
        { ...issue, state: "closed", labels: [] },
        operationId,
        null,
        null,
      );
      // Lost labels only lose readiness under a label rule; with no rule the closure stands.
      if (readiness)
        assert.ok(
          domain.admission(taskId, true).reasons.includes("source-hold"),
        );
      else assert.equal(domain.admission(taskId, true).eligible, true);
      sources.reconcileBlockers("I1", {
        complete: false,
        blockers: [],
        reason: "unavailable",
      });
      assert.ok(
        domain
          .admission(taskId, true)
          .reasons.includes("imported-blockers-unknown"),
      );
      sources.reconcileBlockers("I1", {
        complete: true,
        blockers: [],
        reason: null,
      });
      sources.reconcileSelection(projectId, "repo", {
        complete: false,
        issues: [],
        reason: "unavailable",
      });
      assert.ok(
        domain.admission(taskId, true).reasons.includes("source-withdrawn"),
      );
    } finally {
      db.close();
    }
  });

test("imported service completes after own merge with actual open-only discovery and current closure label proof", async () => {
  const f = await deliveryFixture("through-merge", true);
  try {
    assert.equal(
      (
        await f.call("cab_register_pr", {
          repositoryId: "R1",
          prNumber: 7,
          expectedPrNodeId: "P7",
          expectedHeadSha: f.getPr().headSha,
        })
      ).success,
      true,
    );
    const merged = await f.call("cab_external_action", {
      operationId: randomUUID(),
      action: {
        kind: "pr.merge",
        target: {
          repositoryId: "R1",
          nodeId: "P7",
          number: 7,
          headRef: "cb/change",
          baseRef: "main",
          expectedHeadSha: f.getPr().headSha,
        },
        method: "squash",
        reviewedResultIds: [],
      },
    });
    assert.equal(merged.success, true);
    assert.equal(
      f.service.githubSources().issue("I1")?.observedState,
      "closed",
    );
    assert.equal(f.service.githubSources().memberships("I1").length, 0);
    assert.equal(f.domain.admission(f.taskId, true).eligible, true);
    assert.equal(f.domain.task(f.taskId).ready, 0);
    f.turns[0]?.release();
    await f.waitTurn(1);
    assert.equal(
      (await f.call("cab_request_completion", { reviewedResultIds: [] }, 1))
        .success,
      true,
    );
    f.turns[1]?.release();
    const deadline = Date.now() + 5000;
    while (f.domain.task(f.taskId).state !== "done") {
      if (Date.now() > deadline)
        throw new Error("Own-closure completion did not finalize");
      await new Promise<void>((r) => setImmediate(r));
    }
    assert.equal(f.effects.length, 1);
  } finally {
    await f.close();
  }
});

test("own merge cannot hide simultaneous independent readiness label loss", async () => {
  const f = await deliveryFixture("through-merge", true);
  try {
    assert.equal(
      (
        await f.call("cab_register_pr", {
          repositoryId: "R1",
          prNumber: 7,
          expectedPrNodeId: "P7",
          expectedHeadSha: f.getPr().headSha,
        })
      ).success,
      true,
    );
    f.setSourceLabels([]);
    assert.equal(
      (
        await f.call("cab_external_action", {
          operationId: randomUUID(),
          action: {
            kind: "pr.merge",
            target: {
              repositoryId: "R1",
              nodeId: "P7",
              number: 7,
              headRef: "cb/change",
              baseRef: "main",
              expectedHeadSha: f.getPr().headSha,
            },
            method: "squash",
            reviewedResultIds: [],
          },
        })
      ).success,
      true,
    );
    assert.ok(
      f.domain.admission(f.taskId, true).reasons.includes("source-hold"),
    );
    assert.equal(f.domain.task(f.taskId).state, "open");
  } finally {
    await f.close();
  }
});

type Fixture = Awaited<ReturnType<typeof deliveryFixture>>;
async function treatClosureAs(f: Fixture, closedIssues: "done" | "skip") {
  const { version } = f.domain.githubConfiguration(f.projectId);
  f.domain.execute({
    type: "github.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: f.projectId,
    expectedVersion: version,
    credentialRef: "env:FIXTURE_SOURCE",
    selections: [{ id: "repo", keep: true }],
    readiness: {
      mode: "any",
      conditions: [{ kind: "label", operator: "has", name: "ready" }],
    },
    closedIssues,
  });
  f.domain.execute({
    type: "github.activate",
    actor: "operator",
    key: randomUUID(),
    projectId: f.projectId,
    selectionId: "repo",
    expectedVersion: version + 1,
  });
  await f.service.refreshGitHub();
}
async function mergeFixturePr(f: Fixture) {
  await registerFixturePr(f);
  const merged = await f.call("cab_external_action", {
    operationId: randomUUID(),
    action: {
      kind: "pr.merge",
      target: {
        repositoryId: "R1",
        nodeId: "P7",
        number: 7,
        headRef: "cb/change",
        baseRef: "main",
        expectedHeadSha: f.getPr().headSha,
      },
      method: "squash",
      reviewedResultIds: [],
    },
  });
  assert.equal(merged.success, true, merged.text);
  f.setIssueOpen(false);
  await f.service.refreshGitHub();
}
async function closeOwnFixtureIssue(f: Fixture) {
  f.setActionOutcome({
    state: "confirmed-success",
    reason: null,
    receipt: { nodeId: "I1", issueClosed: true },
  });
  const closed = await closeFixtureIssue(f);
  assert.equal(closed.success, true, closed.text);
  f.setIssueOpen(false);
  await f.service.refreshGitHub();
}
function supersessions(f: Fixture) {
  const db = (f.service as unknown as { db: DatabaseSync }).db;
  return db
    .prepare("SELECT operationId FROM source_closure_supersessions")
    .all()
    .map((row) => String(row.operationId));
}
/** Releases the running lead turn and refreshes until the task settles into `state`. */
async function settleInto(f: Fixture, state: "done" | "open") {
  f.turns.at(-1)?.release();
  const deadline = Date.now() + 5000;
  for (;;) {
    await f.service.refreshGitHub();
    if (
      f.domain.task(f.taskId).state === state &&
      !f.service.list().some((i) => i.state === "running")
    )
      return;
    if (Date.now() > deadline) throw new Error(`Task did not settle ${state}`);
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}
const independentClose = {
  state: "closed" as const,
  closedEvent: {
    id: "CE2",
    closerKind: "none" as const,
    closerPrNodeId: null,
  },
};

for (const mode of ["done", "skip"] as const)
  test(`own merge, reopen, then independent closure is provider closure (${mode})`, async () => {
    const f = await deliveryFixture("through-merge", true);
    try {
      await treatClosureAs(f, mode);
      await mergeFixturePr(f);
      const sources = f.service.githubSources();
      assert.equal(sources.deliveryClosure("I1")?.closedEventId, "CE1");
      assert.equal(f.domain.hasOwnDeliveryClosure(f.taskId), true);
      f.setClosedIssue({ state: "open" });
      f.setIssueOpen(true);
      await f.service.refreshGitHub();
      assert.equal(supersessions(f).length, 1);
      assert.equal(sources.hold("I1")?.reason, "closed");
      assert.equal(sources.issue("I1")?.observedState, "open");
      f.setClosedIssue(independentClose);
      f.setIssueOpen(false);
      await f.service.refreshGitHub();
      assert.equal(f.domain.providerClosure(f.taskId), "held");
      await settleInto(f, "done");
      assert.ok(sources.providerCompletion(f.taskId));
    } finally {
      await f.close();
    }
  });

test("an own closure that is never reopened is not provider-completed", async () => {
  const f = await deliveryFixture("through-merge", true);
  try {
    await treatClosureAs(f, "done");
    await mergeFixturePr(f);
    await f.service.refreshGitHub();
    const sources = f.service.githubSources();
    assert.equal(
      sources.completeFromProviderClosure(f.taskId, () => true),
      false,
    );
    assert.equal(f.domain.providerClosure(f.taskId), null);
    assert.deepEqual(supersessions(f), []);
    f.turns[0]?.release();
    await f.waitTurn(1);
    assert.equal(
      (await f.call("cab_request_completion", { reviewedResultIds: [] }, 1))
        .success,
      true,
    );
    await settleInto(f, "done");
    assert.equal(sources.providerCompletion(f.taskId), undefined);
  } finally {
    await f.close();
  }
});

for (const kind of ["pr.merge", "issue.close"] as const)
  test(`a reopen and independent re-close between passes is not re-attributed (${kind})`, async () => {
    const f = await deliveryFixture(
      kind === "pr.merge" ? "through-merge" : "reviewable-pr",
      true,
    );
    try {
      await treatClosureAs(f, "done");
      if (kind === "pr.merge") await mergeFixturePr(f);
      else await closeOwnFixtureIssue(f);
      const sources = f.service.githubSources();
      assert.equal(sources.deliveryClosure("I1")?.closedEventId, "CE1");
      assert.equal(f.domain.hasOwnDeliveryClosure(f.taskId), true);
      f.setClosedIssue(independentClose);
      await f.service.refreshGitHub();
      assert.equal(supersessions(f).length, 1);
      // The pin is kept as audit history; it is not re-recorded for the new closure.
      assert.equal(sources.deliveryClosure("I1")?.closedEventId, "CE1");
      assert.equal(f.domain.hasOwnDeliveryClosure(f.taskId), false);
      assert.equal(f.domain.providerClosure(f.taskId), "held");
      await settleInto(f, "done");
      assert.notEqual(sources.providerCompletion(f.taskId), undefined);
    } finally {
      await f.close();
    }
  });

test("unproved merge attribution gets an explained hold, distinct from a failed read", async () => {
  const f = await deliveryFixture("through-merge", true);
  try {
    await treatClosureAs(f, "done");
    f.setClosedIssue({
      state: "closed",
      closedEvent: {
        id: "CE9",
        closerKind: "pull-request",
        closerPrNodeId: "P9",
      },
    });
    await mergeFixturePr(f);
    const sources = f.service.githubSources();
    assert.equal(sources.hold("I1")?.reason, "closure-attribution-unproved");
    assert.equal(sources.deliveryClosure("I1"), undefined);
    assert.equal(f.domain.providerClosure(f.taskId), "unattributed");
    assert.equal(
      sources.completeFromProviderClosure(f.taskId, () => true),
      false,
    );
    // Reopening, the recovery, supersedes the own closure although the reopened issue
    // has left the merged PR's closed list; a later closure is provider closure.
    f.setClosedIssue({ state: "open" });
    f.setIssueOpen(true);
    await f.service.refreshGitHub();
    assert.deepEqual(f.getPr().closedIssueNodeIds, ["I1"]);
    assert.equal(sources.hold("I1")?.reason, "closed");
    assert.equal(supersessions(f).length, 1);
    assert.equal(f.domain.providerClosure(f.taskId), null);
    f.setClosedIssue(independentClose);
    f.setIssueOpen(false);
    await settleInto(f, "done");
    assert.notEqual(sources.providerCompletion(f.taskId), undefined);
  } finally {
    await f.close();
  }
  const failed = await deliveryFixture("through-merge", true);
  try {
    failed.setClosedIssue(new Error("unavailable"));
    await mergeFixturePr(failed);
    assert.equal(
      failed.service.githubSources().hold("I1")?.reason,
      "closure-read-unavailable",
    );
    assert.equal(failed.domain.providerClosure(failed.taskId), null);
  } finally {
    await failed.close();
  }
});

test("issue.close attribution without a pin requires a null closer", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    f.setClosedIssue({
      state: "closed",
      closedEvent: {
        id: "CE1",
        closerKind: "pull-request",
        closerPrNodeId: "P7",
      },
    });
    await closeOwnFixtureIssue(f);
    const sources = f.service.githubSources();
    assert.equal(sources.hold("I1")?.reason, "closure-attribution-unproved");
    assert.equal(f.domain.providerClosure(f.taskId), "unattributed");
    assert.equal(f.domain.hasOwnDeliveryClosure(f.taskId), false);
  } finally {
    await f.close();
  }
});

test("a done task's confirmed own closure is not re-read on refresh", async () => {
  const f = await deliveryFixture("through-merge", true);
  try {
    await treatClosureAs(f, "done");
    await mergeFixturePr(f);
    f.turns[0]?.release();
    await f.waitTurn(1);
    assert.equal(
      (await f.call("cab_request_completion", { reviewedResultIds: [] }, 1))
        .success,
      true,
    );
    await settleInto(f, "done");
    assert.equal(f.domain.task(f.taskId).state, "done");
    assert.equal(f.domain.hasOwnDeliveryClosure(f.taskId), true);
    const before = f.closedIssueReads();
    f.setClosedIssue(new Error("unavailable"));
    await f.service.refreshGitHub();
    assert.equal(f.closedIssueReads(), before);
    assert.notEqual(
      f.service.githubSources().hold("I1")?.reason,
      "closure-read-unavailable",
    );
  } finally {
    await f.close();
  }
});

test("a confirmed merge keeps its successful receipt when the follow-up refresh fails", async () => {
  const f = await deliveryFixture("through-merge", true);
  try {
    await treatClosureAs(f, "done");
    await registerFixturePr(f);
    (f.service as unknown as { refreshGitHub(): Promise<void> }).refreshGitHub =
      async () => {
        throw new Error("refresh failed");
      };
    const merged = await f.call("cab_external_action", {
      operationId: randomUUID(),
      action: {
        kind: "pr.merge",
        target: {
          repositoryId: "R1",
          nodeId: "P7",
          number: 7,
          headRef: "cb/change",
          baseRef: "main",
          expectedHeadSha: f.getPr().headSha,
        },
        method: "squash",
        reviewedResultIds: [],
      },
    });
    assert.equal(merged.success, true, merged.text);
    assert.match(merged.text, /: confirmed-success/);
    assert.doesNotMatch(merged.text, /rejected or held/);
    const deadline = Date.now() + 5000;
    while (!f.service.backgroundFailureObserved()) {
      if (Date.now() > deadline) throw new Error("No background failure");
      await new Promise<void>((r) => setTimeout(r, 5));
    }
  } finally {
    await f.close();
  }
});

const closedOk = {
  state: "confirmed-success" as const,
  reason: null,
  receipt: { nodeId: "I1", number: 1, issueClosed: true },
};
/** Registers and settles the PR once, then has the lead close the issue; the source reads closed after the close. */
async function settleThenClose(
  f: Fixture,
  outcome: Parameters<Fixture["setActionOutcome"]>[0] = closedOk,
  beforeClose: () => void = () => {},
) {
  await registerFixturePr(f);
  await settleFixturePr(f);
  const settled = Number(f.domain.task(f.taskId).version);
  beforeClose();
  f.setActionOutcome(outcome);
  f.onInspection(() => f.setIssueOpen(false));
  await closeFixtureIssue(f);
  f.onInspection(undefined);
  return settled;
}
/** The closure-hold notice starts a fresh lead turn once the current one ends; completion is requested there. */
async function requestCompletionAfterClose(
  f: Fixture,
  beforeRequest?: () => Promise<void>,
) {
  const next = f.turns.length;
  f.turns.at(-1)?.release();
  const deadline = Date.now() + 5000;
  while (f.turns.length === next) {
    if (Date.now() > deadline) throw new Error("No notice turn started");
    await f.service.refreshGitHub();
    await new Promise<void>((r) => setTimeout(r, 5));
  }
  await beforeRequest?.();
  return f.call("cab_request_completion", { reviewedResultIds: [] }, next);
}
function blockers(f: Fixture) {
  return f.service
    .delivery()
    .completionBlockers(f.taskId, Number(f.domain.task(f.taskId).version));
}
const awaitingSettlement = "reviewable-pr-awaiting-current-settlement";

test("a settlement survives cab's own confirmed issue close and completes without settling again", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    const settled = await settleThenClose(f);
    await f.service.refreshGitHub();
    assert.notEqual(Number(f.domain.task(f.taskId).version), settled);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    assert.equal((await requestCompletionAfterClose(f)).success, true);
    await settleInto(f, "done");
  } finally {
    await f.close();
  }
});

test("a settlement does not survive a readiness label lost in the closure read", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await settleThenClose(f, closedOk, () => f.setSourceLabels([]));
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

// Imported text is live: an edit is not structure, so it neither ends nor restores a settlement.
test("a settlement survives a title edit in the closure read", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await settleThenClose(f, closedOk, () =>
      f.setSourceTitle("Edited after settlement"),
    );
    await f.service.refreshGitHub();
    assert.equal(f.domain.task(f.taskId).title, "Edited after settlement");
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

test("a title edit after a carried closure leaves the settlement standing", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await settleThenClose(f);
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement));
    f.setSourceTitle("Edited after the close");
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    assert.equal((await requestCompletionAfterClose(f)).success, true);
    await settleInto(f, "done");
  } finally {
    await f.close();
  }
});

test("a settlement does not survive a closure made outside cab", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    f.setIssueOpen(false);
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

for (const outcome of [
  { state: "uncertain", reason: "unproved", receipt: null },
  { state: "confirmed-failure", reason: "refused", receipt: null },
] as const)
  test(`a settlement does not survive a ${outcome.state} issue close`, async () => {
    const f = await deliveryFixture("reviewable-pr", true);
    try {
      await settleThenClose(f, outcome);
      await f.service.refreshGitHub();
      assert.ok(blockers(f).includes(awaitingSettlement));
      if (outcome.state === "uncertain") {
        // The sync saw the closure before it was proved: proof then carries it.
        f.setInspectOutcome(closedOk);
        await f.service.refreshGitHub();
        assert.ok(
          !blockers(f).includes(awaitingSettlement),
          String(blockers(f)),
        );
      }
    } finally {
      await f.close();
    }
  });

test("a source read that still lists the issue open does not end the carried settlement", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    f.setActionOutcome(closedOk);
    // The default listing shows the issue open after the close, so each refresh flaps readiness.
    const closed = await closeFixtureIssue(f);
    assert.equal(closed.success, true, closed.text);
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
    f.setIssueOpen(false);
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    assert.equal((await requestCompletionAfterClose(f)).success, true);
    await settleInto(f, "done");
  } finally {
    await f.close();
  }
});

test("a reopen after a carried closure brings the settlement hold back", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await settleThenClose(f);
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement));
    f.setClosedIssue({ state: "open" });
    f.setIssueOpen(true);
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
    f.setIssueOpen(false);
    f.setClosedIssue(undefined);
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

test("a settlement made while a lagging listing shows the closed issue open survives the rest of the closure chain", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    f.setActionOutcome(closedOk);
    assert.equal((await closeFixtureIssue(f)).success, true);
    await f.service.refreshGitHub();
    const delivery = f.service.delivery();
    await f.service.settleHandback({
      actor: "operator",
      key: randomUUID(),
      taskId: f.taskId,
      expectedTaskVersion: Number(f.domain.task(f.taskId).version),
      expectedDeliveryRevision: delivery.delivery(f.taskId)?.revision ?? 0,
      expectedPolicyVersion: delivery.configuration(f.projectId).version,
      repositoryId: "R1",
      prNumber: 7,
      expectedPrNodeId: "P7",
      expectedHeadSha: f.getPr().headSha,
      decision: "accepted",
    });
    assert.ok(!blockers(f).includes(awaitingSettlement));
    f.setIssueOpen(false);
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

test("a replacement settlement after another change survives a later lagging close cycle", async () => {
  const f = await deliveryFixture("reviewable-pr", true);
  try {
    await settleThenClose(f);
    await f.service.refreshGitHub();
    // A structural change: the issue's blockers become unknown, then clear on the next sync.
    f.service.githubSources().reconcileBlockers("I1", {
      complete: false,
      blockers: [],
      reason: "http-403",
    });
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
    const delivery = f.service.delivery();
    await f.service.settleHandback({
      actor: "operator",
      key: randomUUID(),
      taskId: f.taskId,
      expectedTaskVersion: Number(f.domain.task(f.taskId).version),
      expectedDeliveryRevision: delivery.delivery(f.taskId)?.revision ?? 0,
      expectedPolicyVersion: delivery.configuration(f.projectId).version,
      repositoryId: "R1",
      prNumber: 7,
      expectedPrNodeId: "P7",
      expectedHeadSha: f.getPr().headSha,
      decision: "accepted",
    });
    assert.ok(!blockers(f).includes(awaitingSettlement));
    // The listing lags (shows the issue open), then catches up: only the closure's own bumps.
    f.setIssueOpen(undefined);
    await f.service.refreshGitHub();
    f.setIssueOpen(false);
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

/** A fresh operator settlement of the PR as it stands now. */
async function settleAgain(
  f: Fixture,
  key: ReturnType<typeof randomUUID> = randomUUID(),
  decision: "accepted" | "closed" = "accepted",
) {
  const delivery = f.service.delivery();
  return f.service.settleHandback({
    actor: "operator",
    key,
    taskId: f.taskId,
    expectedTaskVersion: Number(f.domain.task(f.taskId).version),
    expectedDeliveryRevision: delivery.delivery(f.taskId)?.revision ?? 0,
    expectedPolicyVersion: delivery.configuration(f.projectId).version,
    repositoryId: "R1",
    prNumber: 7,
    expectedPrNodeId: "P7",
    expectedHeadSha: f.getPr().headSha,
    decision,
  });
}
const receipts = (f: Fixture) =>
  Number(
    (
      databaseOf(f.service)
        .prepare("SELECT COUNT(*) AS n FROM delivery_settlement_receipts")
        .get() as { n: number }
    ).n,
  );

// Ready and the task version only move when the rule's result flips: a value that moves between two
// satisfying values changes neither, so the settlement itself has to bind the values the rule reads.
test("a Project field moved between two Ready options ends the settlement without moving Ready or the version", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    const settled = Number(f.domain.task(f.taskId).version);
    assert.equal(receipts(f), 1);
    f.setStatus(fixtureProject.inReview);
    await f.service.refreshGitHub();
    assert.equal(f.domain.task(f.taskId).ready, 1);
    assert.equal(Number(f.domain.task(f.taskId).version), settled);
    assert.ok(blockers(f).includes(awaitingSettlement));
    // The change is latched: reading the old option again does not bring the settlement back.
    f.setStatus(fixtureProject.todo);
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
    // Replaying the old key returns its receipt and recovers nothing.
    const old = databaseOf(f.service)
      .prepare("SELECT commandKey AS key FROM delivery_settlement_readiness")
      .get() as { key: string } | undefined;
    assert.ok(old);
    await assert.rejects(
      () => settleAgain(f, old.key as ReturnType<typeof randomUUID>),
      /different material/,
    );
    assert.equal(receipts(f), 1);
    assert.ok(blockers(f).includes(awaitingSettlement));
    // A fresh settlement captures what is observed now.
    await settleAgain(f);
    assert.equal(receipts(f), 2);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

test("a settlement is held by a Project field change seen with the close, and one fresh settlement recovers it", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await settleThenClose(f, closedOk, () =>
      f.setStatus(fixtureProject.inReview),
    );
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
    await settleAgain(f);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

test("a close with no other change needs exactly one settlement for a Project field rule", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await settleThenClose(f);
    await f.service.refreshGitHub();
    assert.equal(receipts(f), 1);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    assert.equal((await requestCompletionAfterClose(f)).success, true);
    await settleInto(f, "done");
  } finally {
    await f.close();
  }
});

// GitHub's "Item closed" Project workflow sets Status to Done, which the fixture rule does not accept.
test("a Project Status moved to Done by the workflow after cab's own close keeps the one settlement and the completion request", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await settleThenClose(f);
    await f.service.refreshGitHub();
    assert.equal(receipts(f), 1);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    // The workflow runs after the close was proven: the next Project read shows Done.
    const completion = await requestCompletionAfterClose(f, async () => {
      f.setStatus(fixtureProject.done);
      await f.service.refreshGitHub();
      await f.service.refreshGitHub();
      assert.equal(
        f.service.githubSources().issue("I1")?.observedState,
        "closed",
      );
      assert.ok(
        f.service
          .delivery()
          .actions(f.taskId)
          .some(
            (action) =>
              action.request.action.kind === "issue.close" &&
              action.state === "confirmed-success",
          ),
      );
      const db = databaseOf(f.service);
      assert.equal(
        (
          db
            .prepare("SELECT reason FROM source_holds WHERE active = 1")
            .get() as { reason: string }
        ).reason,
        "closed",
      );
      assert.match(
        String(
          (
            db.prepare("SELECT fields FROM source_memberships").get() as {
              fields: string;
            }
          ).fields,
        ),
        new RegExp(fixtureProject.done),
      );
      assert.equal(latched(f), 0);
      assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    });
    assert.equal(completion.success, true, completion.text);
    assert.equal(receipts(f), 1);
    await settleInto(f, "done");
    assert.equal(f.domain.task(f.taskId).state, "done");
  } finally {
    await f.close();
  }
});

const latched = (f: Fixture) =>
  Number(
    (
      databaseOf(f.service)
        .prepare("SELECT invalidated FROM delivery_settlement_readiness")
        .get() as { invalidated: number }
    ).invalidated,
  );

test("the same Status move with no own close ends the settlement", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    f.setStatus(fixtureProject.done);
    await f.service.refreshGitHub();
    assert.equal(latched(f), 1);
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("a move to an option the rule accepts during an own close ends the settlement", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await settleThenClose(f, closedOk, () =>
      f.setStatus(fixtureProject.inReview),
    );
    await f.service.refreshGitHub();
    assert.equal(latched(f), 1);
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("a referenced label changed alongside Done still ends the settlement", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    const db = databaseOf(f.service);
    const row = db
      .prepare("SELECT readiness FROM project_task_sources WHERE projectId = ?")
      .get(f.projectId) as { readiness: string };
    const rule = JSON.parse(row.readiness) as {
      mode: string;
      conditions: unknown[];
    };
    rule.conditions.push({ kind: "label", operator: "has", name: "ready" });
    db.prepare(
      "UPDATE project_task_sources SET readiness = ? WHERE projectId = ?",
    ).run(JSON.stringify(rule), f.projectId);
    await f.service.refreshGitHub();
    await settleThenClose(f);
    f.setStatus(fixtureProject.done);
    f.setSourceLabels([]);
    await f.service.refreshGitHub();
    await f.service.refreshGitHub();
    assert.equal(latched(f), 1);
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("another referenced Project field changed alongside Done ends the settlement", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    const db = databaseOf(f.service);
    const row = db
      .prepare("SELECT readiness FROM project_task_sources WHERE projectId = ?")
      .get(f.projectId) as { readiness: string };
    const rule = JSON.parse(row.readiness) as { conditions: unknown[] };
    rule.conditions.push({
      kind: "project-field",
      projectNodeId: fixtureProject.projectNodeId,
      fieldNodeId: "FLD2",
      operator: "in",
      optionNodeIds: ["other"],
    });
    db.prepare(
      "UPDATE project_task_sources SET readiness = ? WHERE projectId = ?",
    ).run(JSON.stringify(rule), f.projectId);
    await f.service.refreshGitHub();
    await settleThenClose(f);
    f.service.githubSources().reconcileSelection(f.projectId, "repo", {
      complete: true,
      reason: null,
      issues: [
        {
          providerInstance: "github.com",
          nodeId: "I1",
          repositoryId: "R1",
          repositoryName: "org/repo",
          number: 1,
          title: "T",
          body: "O",
          state: "closed",
          labels: ["ready"],
          projectItemNodeId: fixtureProject.itemNodeId,
          projectFields: [
            {
              projectNodeId: fixtureProject.projectNodeId,
              fieldNodeId: fixtureProject.fieldNodeId,
              optionNodeId: fixtureProject.done,
            },
            {
              projectNodeId: fixtureProject.projectNodeId,
              fieldNodeId: "FLD2",
              optionNodeId: "other",
            },
          ],
        },
      ],
    });
    assert.equal(latched(f), 1);
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("closure Project proof is bound to the current complete unlatched settlement and exact operation", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await settleThenClose(f);
    f.setStatus(fixtureProject.done);
    await f.service.refreshGitHub();
    const db = databaseOf(f.service);
    const delivery = f.service.delivery();
    assert.ok(delivery.closureProjectFields(f.taskId));
    assert.equal(
      delivery.closureProjectFields(f.taskId, "other-operation"),
      null,
    );
    const action = db
      .prepare("SELECT operationId, recordJson FROM delivery_actions")
      .get() as { operationId: string; recordJson: string };
    db.prepare(
      "UPDATE delivery_actions SET recordJson = json_set(recordJson, '$.state', 'uncertain') WHERE operationId = ?",
    ).run(action.operationId);
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.prepare(
      "UPDATE delivery_actions SET recordJson = ? WHERE operationId = ?",
    ).run(action.recordJson, action.operationId);
    db.prepare(
      "INSERT INTO source_closure_supersessions VALUES ('github', 'github.com', 'I1', ?, 'now')",
    ).run(action.operationId);
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.prepare(
      "DELETE FROM source_closure_supersessions WHERE operationId = ?",
    ).run(action.operationId);
    db.exec("UPDATE external_items SET observedState = 'open'");
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.exec("UPDATE external_items SET observedState = 'closed'");
    const frozen = db
      .prepare("SELECT inputsJson FROM delivery_settlement_readiness")
      .get() as { inputsJson: string };
    db.prepare(
      "UPDATE delivery_settlement_readiness SET inputsJson = json_set(inputsJson, '$.item', 'other')",
    ).run();
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.prepare("UPDATE delivery_settlement_readiness SET inputsJson = ?").run(
      frozen.inputsJson,
    );
    db.prepare(
      "UPDATE delivery_settlement_readiness SET inputsJson = json_set(inputsJson, '$.rule', 'null')",
    ).run();
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.prepare("UPDATE delivery_settlement_readiness SET inputsJson = ?").run(
      frozen.inputsJson,
    );
    db.exec("UPDATE delivery_settlement_readiness SET invalidated = 1");
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.exec("UPDATE delivery_settlement_readiness SET invalidated = 0");
    db.exec("UPDATE source_sync_state SET complete = 0");
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.exec("UPDATE source_sync_state SET complete = 1");
    db.exec(
      "UPDATE delivery_settlement_readiness SET commandKey = 'other-key'",
    );
    assert.equal(delivery.closureProjectFields(f.taskId), null);
    db.exec("DELETE FROM delivery_settlement_readiness");
    assert.equal(delivery.closureProjectFields(f.taskId), null);
  } finally {
    await f.close();
  }
});

// A repository selection lists the closed issue; the open-only Project selection stops listing it.
const projectAndRepository = () =>
  deliveryFixture("reviewable-pr", true, true, undefined, undefined, true);

test("a Project selection that stops listing the closed issue keeps the settlement while a repository selection still does", async () => {
  const f = await projectAndRepository();
  try {
    await settleThenClose(f);
    // The Project membership is dropped after two complete reads without the issue.
    for (let i = 0; i < 3; i++) await f.service.refreshGitHub();
    const memberships = databaseOf(f.service)
      .prepare("SELECT selectionId FROM source_memberships")
      .all() as { selectionId: string }[];
    assert.deepEqual(
      memberships.map((m) => m.selectionId),
      ["repo-all"],
    );
    assert.equal(latched(f), 0);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    assert.equal((await requestCompletionAfterClose(f)).success, true);
    assert.equal(receipts(f), 1);
    await settleInto(f, "done");
  } finally {
    await f.close();
  }
});

test("a Project field that changes while its membership remains ends the settlement, whatever a repository selection lists", async () => {
  const f = await projectAndRepository();
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    f.setStatus(fixtureProject.inReview);
    await f.service.refreshGitHub();
    assert.equal(latched(f), 1);
    f.setActionOutcome(closedOk);
    f.onInspection(() => f.setIssueOpen(false));
    await closeFixtureIssue(f);
    f.onInspection(undefined);
    for (let i = 0; i < 3; i++) await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("a closed issue a filtered listing drops keeps the settlement's Project field values", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await settleThenClose(f);
    await f.service.refreshGitHub();
    databaseOf(f.service).exec("DELETE FROM source_memberships");
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});

test("accepting a handback needs observed inputs, and closing the outcome does not", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await registerFixturePr(f);
    f.turns[0]?.release();
    databaseOf(f.service).exec("DELETE FROM source_memberships");
    await assert.rejects(() => settleAgain(f), /not fully observed/);
    await settleAgain(f, randomUUID(), "closed");
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("a readiness label removed while another still satisfies the rule ends the settlement", async () => {
  const f = await deliveryFixture("reviewable-pr", true, false, undefined, [
    "ready",
    "approved",
  ]);
  try {
    f.setSourceLabels(["ready", "approved"]);
    await f.service.refreshGitHub();
    await registerFixturePr(f);
    await settleFixturePr(f);
    const settled = Number(f.domain.task(f.taskId).version);
    // Case, order and unrelated labels are not inputs.
    f.setSourceLabels(["Approved", "chore", "READY"]);
    await f.service.refreshGitHub();
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    f.setSourceLabels(["approved", "chore"]);
    await f.service.refreshGitHub();
    assert.equal(f.domain.task(f.taskId).ready, 1);
    assert.equal(Number(f.domain.task(f.taskId).version), settled);
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("a label change seen with the close holds the settlement even though Ready stays true", async () => {
  const f = await deliveryFixture("reviewable-pr", true, false, undefined, [
    "ready",
    "approved",
  ]);
  try {
    f.setSourceLabels(["ready", "approved"]);
    await f.service.refreshGitHub();
    await settleThenClose(f, closedOk, () => f.setSourceLabels(["approved"]));
    await f.service.refreshGitHub();
    assert.ok(blockers(f).includes(awaitingSettlement));
  } finally {
    await f.close();
  }
});

test("a settlement without captured readiness inputs, or inputs a read cannot vouch for, holds", async () => {
  const f = await deliveryFixture("reviewable-pr", true, true);
  try {
    await registerFixturePr(f);
    await settleFixturePr(f);
    assert.ok(!blockers(f).includes(awaitingSettlement));
    // A selection without a complete read cannot vouch for the old values.
    databaseOf(f.service).exec("UPDATE source_sync_state SET complete = 0");
    assert.ok(blockers(f).includes(awaitingSettlement));
    databaseOf(f.service).exec("UPDATE source_sync_state SET complete = 1");
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
    // A settlement made before inputs were captured is held until settled again.
    databaseOf(f.service).exec("DELETE FROM delivery_settlement_readiness");
    assert.ok(blockers(f).includes(awaitingSettlement));
    await settleAgain(f);
    assert.ok(!blockers(f).includes(awaitingSettlement), String(blockers(f)));
  } finally {
    await f.close();
  }
});
