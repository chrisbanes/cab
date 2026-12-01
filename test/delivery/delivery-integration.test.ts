import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import {
  createReleaseDeliveryFixture,
  publicationWorld,
  until,
  scriptedDeliveryProvider,
} from "../fixtures/delivery-integration.js";
import {
  githubCompareUrl,
  gitlabCompareUrl,
  OperatorApi,
} from "../../src/standalone/operator-api.js";
import { DatabaseSync } from "node:sqlite";
import {
  absentBranchHead,
  canonicalMaterial,
  DeliveryStore,
} from "../../src/core/delivery.js";
import {
  DeliveryArgumentsError,
  DeliveryCoordinator,
  deliveryInternalFailureText,
  deliveryToolFailureText,
} from "../../src/standalone/delivery.js";
import { coordinationTools } from "../../src/standalone/coordination-tools.js";
import { DeliveryHoldError } from "../../src/core/domain-errors.js";
import { z } from "zod";
import {
  gitlabWorld,
  opened,
  repositoryId,
  token,
} from "../fixtures/gitlab-delivery.js";

for (const mode of ["reviewable-pr", "through-merge"] as const) {
  test(`assembled ${mode} uses production HTTP parsing, own closure, terminal completion and durable reopen`, async () => {
    const f = await createReleaseDeliveryFixture(mode);
    try {
      await f.register();
      const premature = await f.call("cab_request_completion", {
        reviewedResultIds: [],
      });
      assert.equal(premature.success, false, premature.text);
      assert.equal(f.service.domain().task(f.taskId).state, "open");
      const operationId = randomUUID();
      f.scripted.state.check = "failure";
      const failed = await f.merge(operationId);
      assert.equal(failed.success, false, failed.text);
      assert.equal(f.scripted.state.writes, 0);
      f.scripted.state.check = "success";
      if (mode === "reviewable-pr") {
        assert.equal((await f.merge()).success, false);
        await f.terminal(1);
        await f.service.settleHandback(f.settlement());
      } else {
        const merged = await f.merge();
        assert.equal(merged.success, true, merged.text);
        assert.equal(f.scripted.state.writes, 1);
        assert.equal(
          f.service.githubSources().issue("I1")?.observedState,
          "closed",
        );
        assert.equal(f.service.githubSources().memberships("I1").length, 0);
        assert.equal(
          f.service.domain().admission(f.taskId, true).eligible,
          true,
        );
        assert.equal(f.service.domain().task(f.taskId).state, "open");
        await f.terminal(1);
      }
      await f.waitTurn(2);
      const completion = await f.call(
        "cab_request_completion",
        { reviewedResultIds: [] },
        2,
      );
      assert.equal(completion.success, true, completion.text);
      assert.equal(f.service.domain().task(f.taskId).state, "open");
      await f.terminal(2);
      await until(
        () => f.service.domain().task(f.taskId).state === "done",
        "eligible Done",
      );
      const binding = f.service.delivery().delivery(f.taskId);
      assert.ok(binding);
      const persisted = f.readDb(
        (db) =>
          db
            .prepare(
              "SELECT recordJson FROM delivery_pr_bindings WHERE taskId=?",
            )
            .get(f.taskId) as { recordJson: string },
      );
      assert.deepEqual(JSON.parse(persisted.recordJson), binding);
      const receipts = f.readDb(
        (db) =>
          db
            .prepare("SELECT COUNT(*) AS n FROM delivery_settlement_receipts")
            .get() as { n: number },
      );
      assert.equal(receipts.n, mode === "reviewable-pr" ? 1 : 0);
      const effects = f.scripted.state.writes;
      await f.reopen();
      assert.equal(f.service.domain().task(f.taskId).state, "done");
      assert.deepEqual(
        f.service.delivery().delivery(f.taskId)?.settlement,
        binding.settlement,
      );
      assert.equal(
        f.service.delivery().delivery(f.taskId)?.observationDigest,
        binding.observationDigest,
      );
      await f.service.coordinationView().refreshDelivery(f.taskId);
      assert.equal(f.scripted.state.writes, effects);
      assert.equal(f.runtime.turns, 0);
    } finally {
      await f.close();
      assert.equal(existsSync(f.directory), false);
    }
  });
}

test("the delivery read links an imported task's pull request in its own repository", async () => {
  const f = await createReleaseDeliveryFixture("reviewable-pr");
  try {
    await f.register();
    const read = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.delivery;
    assert.equal(read?.binding?.url, "https://github.com/org/repo/pull/7");
    assert.equal(read.binding.repositoryName, "org/repo");
    assert.equal(read.binding.draft, false);
    // The fixture's repository has a method and cab's check passed, so nothing holds the merge.
    assert.deepEqual(read.binding.mergeBlockers, []);
  } finally {
    await f.close();
  }
});

test("the delivery read gives no link and no source repository name for a pull request in another repository", async () => {
  const f = await createReleaseDeliveryFixture("reviewable-pr");
  try {
    await f.register();
    await f.terminal(1);
    f.moveBoundPullRequestToRepository("R_kgDOcross");
    await f.reopen();
    const binding = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.delivery?.binding;
    assert.equal(binding?.url, undefined);
    assert.equal(binding?.repositoryName, "R_kgDOcross");
  } finally {
    await f.close();
  }
});

test("connected feedback is literal and deduplicated; changed settlement, outage and task Stop remain conservative across restart", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    await f.register();
    await f.terminal(1);
    f.service.domain().execute({
      type: "project.configure",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: 3,
      paused: true,
    });
    const before = f.service.coordinationView().readTask(f.taskId);
    f.scripted.state.feedback = true;
    await f.service.coordinationView().refreshDelivery(f.taskId);
    const feedback = f.service.delivery().delivery(f.taskId)
      ?.observation.feedback;
    assert.equal(feedback?.[0]?.nodeId, "C1");
    assert.equal(feedback?.[0]?.body, "Repair literal feedback C1");
    const observed = f.service.coordinationView().readTask(f.taskId);
    await f.service.coordinationView().refreshDelivery(f.taskId);
    const repeated = f.service.coordinationView().readTask(f.taskId);
    assert.deepEqual(repeated.messages, observed.messages);
    assert.deepEqual(repeated.requests, observed.requests);
    assert.equal(
      repeated.delivery?.binding?.revision,
      observed.delivery?.binding?.revision,
    );
    assert.equal(f.runtime.turns, 1);
    assert.notDeepEqual(observed, before);
    await until(
      () =>
        f.service
          .turnRequests()
          .some((r) => r.state === "queued" && r.workId.includes(":inbox:")),
      "queued feedback capture",
    );
    const oldWork = f.service
      .turnRequests()
      .find(
        (r) => r.state === "queued" && r.workId.includes(":inbox:"),
      )!.workId;
    const oldCapture = f.readDb((db) =>
      db
        .prepare("SELECT recordJson FROM task_review_contexts WHERE workId=?")
        .get(oldWork),
    );
    await f.reopen();
    assert.equal(f.runtime.turns, 0);
    await f.reopen();
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.deepEqual(
      f.readDb((db) =>
        db
          .prepare("SELECT recordJson FROM task_review_contexts WHERE workId=?")
          .get(oldWork),
      ),
      oldCapture,
    );
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      2,
    );
    assert.equal(f.runtime.turns, 0);
    f.service.domain().execute({
      type: "project.configure",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: 4,
      paused: false,
    });
    await f.service.refreshGitHub();
    await f.waitTurn(1);
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.equal(f.runtime.turns, 1);
    await f.terminal(1);
    await f.service.settleHandback(f.settlement());
    const stale = f.settlement();
    f.scripted.state.head = "3".repeat(40);
    await assert.rejects(() => f.service.settleHandback(stale), /changed/);
    assert.equal(f.service.delivery().delivery(f.taskId)?.settlement, null);
    f.scripted.state.outage = true;
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.ok(f.service.delivery().delivery(f.taskId)?.readError);
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    await f.service.stopTask(f.taskId);
    await until(
      () => !f.service.list().some((i) => i.state === "running"),
      "Stop settles turns",
    );
    await f.reopen();
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare(
                "SELECT COUNT(*) AS n FROM task_writer_holds WHERE taskId=?",
              )
              .get(f.taskId) as { n: number }
          ).n,
      ),
      1,
    );
    assert.equal(f.scripted.state.writes, 0);
    assert.equal(f.runtime.turns, 0);
  } finally {
    await f.close();
  }
});

test("unknown merge effect is held and same-operation replay never repeats the write across restart", async () => {
  const f = await createReleaseDeliveryFixture("through-merge");
  try {
    await f.register();
    f.scripted.state.unknownEffect = true;
    const operationId = randomUUID();
    const result = await f.merge(operationId);
    assert.equal(result.success, false, result.text);
    assert.equal(f.scripted.state.writes, 1);
    assert.equal((await f.merge(operationId)).success, false);
    assert.equal(f.scripted.state.writes, 1);
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    await f.service.stopTask(f.taskId);
    await until(
      () => !f.service.list().some((i) => i.state === "running"),
      "uncertain Stop",
    );
    await f.reopen();
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.equal(f.scripted.state.writes, 1);
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    assert.equal(f.runtime.turns, 0);
    assert.ok(
      f.service
        .delivery()
        .actions(f.taskId)
        .some((a) => a.state === "uncertain"),
    );
  } finally {
    await f.close();
  }
});

test("scripted provider refuses unknown endpoints instead of forwarding fetch", async () => {
  const f = scriptedDeliveryProvider();
  await assert.rejects(
    () =>
      f.provider.inspectPr(
        {
          repositoryId: "R1",
          prNumber: 99,
          expectedPrNodeId: "P99",
          expectedHeadSha: f.state.head,
        },
        {
          version: 1,
          mode: "reviewable-pr",
          credentialRef: null,
          grants: [],
          requiredChecks: [],
        },
      ),
    /Unhandled scripted endpoint/,
  );
  assert.equal(f.state.writes, 0);
});

async function pausedFeedback(
  f: Awaited<ReturnType<typeof createReleaseDeliveryFixture>>,
) {
  await f.register();
  await f.terminal(1);
  f.service.domain().execute({
    type: "project.configure",
    actor: "operator",
    key: randomUUID(),
    projectId: f.projectId,
    expectedVersion: 3,
    paused: true,
  });
  f.scripted.state.feedback = true;
  await f.service.refreshGitHub();
  await until(
    () =>
      f.service
        .list()
        .some((i) => i.workId.includes(":inbox:") && i.state === "ready"),
    "never-admitted inbox intent",
  );
  return f.service
    .turnRequests()
    .find((r) => r.state === "queued" && r.workId.includes(":inbox:"))!;
}

test("startup waits for complete provider/source revalidation before superseding paused inbox work", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    const queued = await pausedFeedback(f);
    let release!: () => void;
    f.scripted.state.sourceWait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reads = f.scripted.state.sourceReads;
    const reopening = f.reopen();
    await until(
      () => f.scripted.state.sourceReads > reads,
      "delayed startup source read",
    );
    assert.equal(f.runtime.turns, 0);
    // Read from SQLite: the service is unpublished until start-up finishes.
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT state FROM turn_requests WHERE workId = ?")
              .get(queued.workId) as { state: string } | undefined
          )?.state,
      ),
      "queued",
    );
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      0,
    );
    release();
    await reopening;
    assert.equal(f.runtime.turns, 0);
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      1,
    );
  } finally {
    await f.close();
  }
});

test("an unproved status-mapping write does not stop startup from superseding paused inbox work, unlike an agent action", async () => {
  for (const actor of ["service", "agent"] as const) {
    const f = await createReleaseDeliveryFixture();
    try {
      const queued = await pausedFeedback(f);
      const operationId = randomUUID();
      const caller =
        actor === "service"
          ? {
              actor: "service",
              purpose: "status-mapping",
              projectId: f.projectId,
              taskId: f.taskId,
              mappingVersion: 1,
              event: "turnStarted",
            }
          : {
              projectId: f.projectId,
              taskId: f.taskId,
              taskVersion: 1,
              assignmentId: randomUUID(),
              assignmentVersion: 1,
              workId: "work",
              workRevision: 1,
              conversationRevision: 1,
            };
      f.seedPersistedState((db) =>
        db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
          operationId,
          f.taskId,
          "0".repeat(64),
          JSON.stringify({
            operationId,
            request: {
              operationId,
              action: {
                kind: "issue.comment",
                target: { repositoryId: "R1", number: 1, nodeId: "I1" },
                body: "Unproved",
              },
            },
            binding: caller,
            policyVersion: 1,
            state: "uncertain",
            attempts: 1,
            beforeState: {},
            observation: {
              state: "uncertain",
              reason: "provider-effect-unproved",
              receipt: null,
            },
            createdAt: 1,
            updatedAt: 1,
          }),
        ),
      );
      assert.ok(queued);
      await f.reopen();
      assert.equal(
        (
          await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
        ).data.attention.codes.includes("external-action-uncertain"),
        actor === "agent",
      );
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM inbox_request_supersessions",
                )
                .get() as { n: number }
            ).n,
        ),
        actor === "service" ? 1 : 0,
        actor,
      );
    } finally {
      await f.close();
    }
  }
});

for (const fault of [
  "source",
  "permission",
  "held",
  "admitted",
  "Stop",
  "effect",
  "absent anchor",
  "cancelled then reopened",
] as const) {
  test(`startup never revives inbox work after ${fault} changes`, async () => {
    const f = await createReleaseDeliveryFixture();
    try {
      const queued = await pausedFeedback(f);
      if (fault === "cancelled then reopened")
        for (const state of ["cancelled", "open"] as const)
          f.service.domain().execute({
            type: "task.configure",
            actor: "operator",
            key: randomUUID(),
            projectId: f.projectId,
            taskId: f.taskId,
            expectedVersion: Number(f.service.domain().task(f.taskId).version),
            state,
          });
      if (fault === "source")
        f.scripted.state.sourceBody = "Changed outcome requiring review";
      if (fault === "permission")
        f.service.domain().execute({
          type: "delivery.configure",
          actor: "operator",
          key: randomUUID(),
          projectId: f.projectId,
          expectedVersion: 2,
          mode: "reviewable-pr",
          credentialRef: null,
          grants: [],
          requiredChecks: [],
        });
      if (fault === "absent anchor")
        f.seedPersistedState((db) =>
          db
            .prepare("DELETE FROM inbox_request_anchors WHERE workId=?")
            .run(queued.workId),
        );
      if (fault === "Stop") await f.service.stopTask(f.taskId);
      if (fault === "held")
        f.seedPersistedState((db) =>
          db
            .prepare(
              "UPDATE execution_intents SET state='held',reason='Independent uncertain execution' WHERE workId=?",
            )
            .run(queued.workId),
        );
      if (fault === "admitted")
        f.seedPersistedState((db) =>
          db
            .prepare(
              "UPDATE execution_intents SET threadId='known-admission' WHERE workId=?",
            )
            .run(queued.workId),
        );
      if (fault === "effect")
        f.seedPersistedState((db) =>
          db
            .prepare(
              "INSERT INTO execution_pending_effects VALUES (?,'fixture-effect','pending','uncertain')",
            )
            .run(queued.workId),
        );
      await f.reopen();
      assert.equal(f.runtime.turns, 0);
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM inbox_request_supersessions",
                )
                .get() as { n: number }
            ).n,
        ),
        0,
      );
      assert.equal(f.service.domain().task(f.taskId).state, "open");
    } finally {
      await f.close();
    }
  });
}

test("lost merge response becomes confirmed only after fresh readback and never replays the write", async () => {
  const f = await createReleaseDeliveryFixture("through-merge");
  try {
    await f.register();
    f.scripted.state.lostResponse = true;
    const result = await f.merge();
    assert.equal(result.success, false);
    assert.equal(f.scripted.state.writes, 1);
    await f.service.stopTask(f.taskId);
    await until(
      () => !f.service.list().some((i) => i.state === "running"),
      "lost-response stop",
    );
    await f.reopen();
    assert.ok(
      f.service
        .delivery()
        .actions(f.taskId)
        .some((a) => a.state === "confirmed-success"),
    );
    assert.equal(f.scripted.state.writes, 1);
    assert.equal(f.service.domain().task(f.taskId).state, "open");
    assert.equal(f.runtime.turns, 0);
  } finally {
    await f.close();
  }
});

test("a pull request whose base advanced, with no up-to-date rule, merges", async () => {
  const f = await createReleaseDeliveryFixture("through-merge");
  try {
    await f.register();
    f.scripted.state.baseTip = "3".repeat(40);
    f.scripted.state.mergeStateStatus = "BEHIND";
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.deepEqual(
      f.service.delivery().delivery(f.taskId)?.observation.mergeBlockers,
      [],
    );
    const merged = await f.merge();
    assert.equal(merged.success, true, merged.text);
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("the lead's delivery feedback says the PR is behind its base and how to update it", async () => {
  const f = await createReleaseDeliveryFixture("through-merge");
  try {
    await f.register();
    f.scripted.state.strict = true;
    f.scripted.state.mergeStateStatus = "BEHIND";
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.deepEqual(
      f.service.delivery().delivery(f.taskId)?.observation.mergeBlockers,
      ["strict-head-behind"],
    );
    assert.match(
      JSON.stringify(f.service.coordinationView().readTask(f.taskId).messages),
      /Behind main: the branch rules require an up-to-date branch, and this PR is behind main\. Update the branch on GitHub, or the lead can request pr\.update-branch\./,
    );
    assert.equal((await f.merge()).success, false);
    assert.equal(f.scripted.state.writes, 0);
  } finally {
    await f.close();
  }
});

test("assembled active child and successful worker terminal cannot independently complete the parent", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    await f.register();
    const worker = randomUUID(),
      assignmentId = randomUUID();
    const d = f.service.domain();
    d.execute({
      type: "profile.create",
      actor: "operator",
      key: randomUUID(),
      profileId: worker,
      name: "Worker",
      instructions: "Worker",
      capabilities: "work",
    });
    d.execute({
      type: "permitted-agents.configure",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: 1,
      candidateProfileIds: [worker],
    });
    d.execute({
      type: "assignment.create",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      taskId: f.taskId,
      assignmentId,
      profileId: worker,
      brief: "Bound child responsibility",
      resultDestination: "lead",
      requesterAssignmentId: null,
    });
    assert.equal(
      (await f.call("cab_request_completion", { reviewedResultIds: [] }, 1))
        .success,
      false,
    );
    await f.terminal(1);
    await f.waitTurn(2);
    assert.equal(
      (await f.call("cab_request_completion", { reviewedResultIds: [] }, 2))
        .success,
      false,
    );
    const result = await f.call(
      "cab_report_result",
      { summary: "Worker successful result" },
      2,
    );
    assert.equal(result.success, true, result.text);
    await f.terminal(2);
    assert.equal(d.task(f.taskId).state, "open");
    assert.equal(f.scripted.state.writes, 0);
  } finally {
    await f.close();
  }
});

test("startup supersession rolls back the entire request and batch change after persistence failure", async () => {
  const f = await createReleaseDeliveryFixture();
  try {
    const queued = await pausedFeedback(f);
    const count = f.service.turnRequests().length;
    f.seedPersistedState((db) =>
      db.exec(
        "CREATE TRIGGER fixture_abort_supersession BEFORE INSERT ON inbox_request_supersessions BEGIN SELECT RAISE(ABORT, 'fixture transaction failure'); END",
      ),
    );
    await assert.rejects(() => f.reopen(), /fixture transaction failure/);
    assert.equal(f.runtime.turns, 0);
    f.readDb((db) => {
      assert.equal(
        (
          db.prepare("SELECT COUNT(*) AS n FROM turn_requests").get() as {
            n: number;
          }
        ).n,
        count,
      );
      assert.equal(
        (
          db
            .prepare("SELECT state FROM turn_requests WHERE workId=?")
            .get(queued.workId) as { state: string }
        ).state,
        "held",
      );
      assert.equal(
        (
          db
            .prepare("SELECT state FROM execution_intents WHERE workId=?")
            .get(queued.workId) as { state: string }
        ).state,
        "held",
      );
      assert.equal(
        (
          db
            .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
            .get() as { n: number }
        ).n,
        0,
      );
      assert.ok(
        db
          .prepare(
            "SELECT 1 FROM coordination_delivery_batches WHERE deliveryWorkId=? AND state='queued'",
          )
          .get(queued.workId),
      );
    });
    f.seedPersistedState((db) =>
      db.exec("DROP TRIGGER fixture_abort_supersession"),
    );
    await f.service.start();
    assert.equal(f.runtime.turns, 0);
    assert.equal(f.service.turnRequests().length, count);
    assert.equal(
      f.readDb(
        (db) =>
          (
            db
              .prepare("SELECT COUNT(*) AS n FROM inbox_request_supersessions")
              .get() as { n: number }
          ).n,
      ),
      0,
    );
  } finally {
    await f.close();
  }
});

for (const control of ["Ready off/on", "dependency add/remove"] as const) {
  test(`startup preserves local task invalidation after ${control}`, async () => {
    const f = await createReleaseDeliveryFixture("reviewable-pr", {}, true);
    try {
      await f.register();
      await f.terminal(1);
      const d = f.service.domain();
      d.execute({
        type: "project.configure",
        actor: "operator",
        key: randomUUID(),
        projectId: f.projectId,
        expectedVersion: 3,
        paused: true,
      });
      const assignment = d.assignments(f.taskId)[0]!;
      await f.service.coordinationView().postOperatorMessage({
        key: randomUUID(),
        taskId: f.taskId,
        recipientAssignmentId: String(assignment.id),
        expectedAssignmentVersion: Number(assignment.version),
        message: "Literal local feedback C1",
      });
      await f.service.refreshGitHub();
      await until(
        () =>
          f.service
            .turnRequests()
            .some((r) => r.state === "queued" && r.workId.includes(":inbox:")),
        "local queued inbox",
      );
      if (control === "Ready off/on") {
        for (const ready of [false, true])
          d.execute({
            type: "task.configure",
            actor: "operator",
            key: randomUUID(),
            projectId: f.projectId,
            taskId: f.taskId,
            expectedVersion: Number(d.task(f.taskId).version),
            ready,
          });
      } else {
        const blockerTaskId = randomUUID();
        d.execute({
          type: "task.create",
          actor: "operator",
          key: randomUUID(),
          projectId: f.projectId,
          taskId: blockerTaskId,
          title: "Blocker",
          outcome: "Blocked",
          ready: false,
        });
        for (const type of ["dependency.add", "dependency.remove"] as const)
          d.execute({
            type,
            actor: "operator",
            key: randomUUID(),
            projectId: f.projectId,
            taskId: f.taskId,
            blockerTaskId,
            expectedVersion: Number(d.task(f.taskId).version),
          });
      }
      await f.reopen();
      assert.equal(f.runtime.turns, 0);
      assert.equal(
        f.readDb(
          (db) =>
            (
              db
                .prepare(
                  "SELECT COUNT(*) AS n FROM inbox_request_supersessions",
                )
                .get() as { n: number }
            ).n,
        ),
        0,
      );
      assert.equal(f.service.domain().task(f.taskId).state, "open");
    } finally {
      await f.close();
    }
  });
}

/** A registered PR with one unresolved thread whose only comment is the reviewer's C1. */
async function threadWorld(mode: "allow" | "approval" | null = "allow") {
  const f = await createReleaseDeliveryFixture();
  f.scripted.state.thread = {
    resolved: false,
    resolvedBy: null,
    comments: [
      { id: "C1", body: "Please fix", state: "SUBMITTED", author: "U_REV" },
    ],
  };
  if (mode)
    f.grant(
      { action: "pr.thread.reply", mode },
      { action: "pr.thread.resolve", mode },
    );
  const registered = await f.register();
  const reply = (body = "Fixed in abc") => ({
    kind: "pr.thread.reply",
    body,
  });
  const resolve = (expectedLatestCommentNodeId: string) => ({
    kind: "pr.thread.resolve",
    expectedLatestCommentNodeId,
  });
  const threadStates = () =>
    f.service
      .delivery()
      .actions(f.taskId)
      .map((a) => [a.request.action.kind, a.state, a.observation?.reason]);
  return { f, reply, resolve, threadStates, registered };
}

test("thread reply and resolve write once each, refuse stale or repeated resolves without writing, and reach the lead and task view", async () => {
  const { f, reply, resolve, threadStates, registered } = await threadWorld();
  try {
    const thread = f.scripted.state.thread;
    assert.ok(thread);
    // The lead's first view of the binding names the thread it can act on.
    assert.match(registered.text, /\nreview-thread T1 latest C1$/);
    assert.deepEqual(
      f.service.delivery().delivery(f.taskId)?.observation.reviewThreads,
      [
        {
          nodeId: "T1",
          isResolved: false,
          firstCommentNodeId: "C1",
          latestCommentNodeId: "C1",
        },
      ],
    );
    const replied = await f.threadAction(reply());
    assert.equal(replied.success, true, replied.text);
    assert.equal(f.scripted.state.threadReplies, 1);
    assert.equal(thread.comments.length, 2);
    assert.equal(thread.comments[1]?.body.match(/cab-operation:/g)?.length, 1);
    // The post-success refresh shows the lead the thread's new latest comment.
    assert.equal(
      f.service.delivery().delivery(f.taskId)?.observation.reviewThreads?.[0]
        ?.latestCommentNodeId,
      "C2",
    );
    const feedback = f.readDb((db) =>
      (
        db
          .prepare(
            "SELECT payload FROM coordination_inbox_events WHERE eventType='pr-delivery' ORDER BY sequence",
          )
          .all() as { payload: string }[]
      ).map((row) => String(JSON.parse(row.payload).reason)),
    );
    assert.match(feedback.at(-1) ?? "", /review-thread T1 latest C2/);

    // Resolving against the comment seen before the reply is stale.
    const stale = await f.threadAction(resolve("C1"));
    assert.equal(stale.success, false);
    assert.match(stale.text, /provider-preflight-held/);
    assert.equal(f.scripted.state.threadResolves, 0);
    const resolved = await f.threadAction(resolve("C2"));
    assert.equal(resolved.success, true, resolved.text);
    assert.equal(f.scripted.state.threadResolves, 1);
    assert.equal(thread.resolved, true);
    const again = await f.threadAction(resolve("C2"));
    assert.equal(again.success, false);
    assert.match(again.text, /provider-preflight-held/);
    assert.equal(f.scripted.state.threadResolves, 1);

    assert.deepEqual(threadStates(), [
      ["pr.thread.reply", "confirmed-success", null],
      ["pr.thread.resolve", "confirmed-failure", "provider-preflight-held"],
      ["pr.thread.resolve", "confirmed-success", null],
      ["pr.thread.resolve", "confirmed-failure", "provider-preflight-held"],
    ]);
    const shown = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.delivery?.actions.map((a) => [a.kind, a.state, a.reason]);
    assert.deepEqual(shown, threadStates());
  } finally {
    await f.close();
  }
});

test("thread actions are denied without a grant", async () => {
  const { f, reply, resolve, threadStates } = await threadWorld(null);
  try {
    for (const action of [reply(), resolve("C1")]) {
      const denied = await f.threadAction(action);
      assert.equal(denied.success, false);
      assert.match(denied.text, /denied \(delivery-authority-denied\)/);
    }
    assert.equal(
      f.scripted.state.threadReplies + f.scripted.state.threadResolves,
      0,
    );
    assert.deepEqual(
      threadStates().map((s) => s[1]),
      ["denied", "denied"],
    );
  } finally {
    await f.close();
  }
});

for (const kind of ["reply", "resolve"] as const)
  test(`a lost ${kind} response is held uncertain and never rewritten across restart`, async () => {
    const { f, reply, resolve, threadStates } = await threadWorld();
    try {
      f.scripted.state[
        kind === "reply" ? "lostThreadReply" : "lostThreadResolve"
      ] = true;
      const operationId = randomUUID();
      const action = kind === "reply" ? reply() : resolve("C1");
      const lost = await f.threadAction(action, operationId);
      assert.equal(lost.success, false);
      assert.deepEqual(threadStates(), [
        [`pr.thread.${kind}`, "uncertain", "provider-effect-unproved"],
      ]);
      const writes = () =>
        kind === "reply"
          ? f.scripted.state.threadReplies
          : f.scripted.state.threadResolves;
      assert.equal(writes(), 1);
      assert.equal((await f.threadAction(action, operationId)).success, false);
      assert.equal(writes(), 1);
      // The task stays held while the outcome is unproved.
      assert.equal(
        (await f.threadAction(reply("Another reply"))).success,
        false,
      );
      assert.equal(f.scripted.state.threadReplies, kind === "reply" ? 1 : 0);
      await f.service.stopTask(f.taskId);
      await until(
        () => !f.service.list().some((i) => i.state === "running"),
        "uncertain Stop",
      );
      await f.reopen();
      await f.service.coordinationView().refreshDelivery(f.taskId);
      // Reconciliation reads the thread back; it never issues a second mutation.
      assert.equal(writes(), 1);
      assert.equal(f.scripted.state.threadReplies, kind === "reply" ? 1 : 0);
      assert.deepEqual(
        threadStates()
          .slice(0, 1)
          .map((s) => s[1]),
        ["confirmed-success"],
      );
    } finally {
      await f.close();
    }
  });

for (const cancelled of [false, true])
  test(`unknown action intervention clears with ${cancelled ? "no cancelled-task wake" : "one durable lead wake"}`, async () => {
    const { f, resolve } = await threadWorld();
    try {
      f.scripted.state.lostThreadResolve = true;
      const operationId = randomUUID();
      assert.equal(
        (await f.threadAction(resolve("C1"), operationId)).success,
        false,
      );
      const api = new OperatorApi(f.service, [f.directory]);
      const detail = (await api.readTask(f.taskId)).data;
      const row = (await api.readTaskListPage()).data.tasks.find(
        (r) => r.id === f.taskId,
      )!;
      assert.ok(detail.attention.codes.includes("external-action-uncertain"));
      assert.deepEqual(detail.attention.codes, row.attention.codes);
      assert.equal(detail.attention.count, row.attention.count);
      const item = (await api.readInbox()).data.items.find(
        (i) =>
          i.kind === "intervention" &&
          i.taskId === f.taskId &&
          i.attentionCode === "external-action-uncertain",
      );
      assert.ok(item && item.kind === "intervention");
      assert.equal(item.attentionCode, "external-action-uncertain");
      assert.equal(item.reason, "External action outcome is unknown");
      assert.equal(
        (await api.readInbox()).data.items.find((i) => i.id === item.id)?.id,
        item.id,
      );
      if (cancelled)
        f.service.domain().execute({
          type: "task.configure",
          actor: "operator",
          key: randomUUID(),
          projectId: f.projectId,
          taskId: f.taskId,
          expectedVersion: Number(f.service.domain().task(f.taskId).version),
          state: "cancelled",
        });
      await f.service.coordinationView().refreshDelivery(f.taskId);
      assert.equal(
        f.service.delivery().action(operationId).state,
        "confirmed-success",
      );
      assert.ok(
        !(await api.readTask(f.taskId)).data.attention.codes.includes(
          "external-action-uncertain",
        ),
      );
      assert.ok(
        !(await api.readInbox()).data.items.some(
          (i) =>
            i.kind === "intervention" &&
            i.taskId === f.taskId &&
            i.attentionCode === "external-action-uncertain",
        ),
      );
      await f.service.coordinationView().refreshDelivery(f.taskId);
      if (cancelled) await f.terminal(1);
      else await f.service.stopTask(f.taskId);
      await until(
        () => !f.service.list().some((i) => i.state === "running"),
        "settled work before restart",
      );
      await f.reopen();
      await f.service.coordinationView().refreshDelivery(f.taskId);
      f.readDb((db) => {
        const events = db
          .prepare(
            "SELECT e.recipientAssignmentId,e.payload FROM coordination_inbox_events e JOIN coordination_external_delivery_notices n ON n.eventId=e.eventId WHERE n.taskId=? AND n.identity=?",
          )
          .all(f.taskId, `external-action-resolved:${operationId}:1`);
        assert.equal(events.length, cancelled ? 0 : 1);
        if (!cancelled) {
          assert.equal(
            events[0]!.recipientAssignmentId,
            f.service
              .domain()
              .leadBindings()
              .find((b) => b.taskId === f.taskId)!.assignmentId,
          );
          assert.match(
            String(events[0]!.payload),
            /pr.thread.resolve.*confirmed-success/,
          );
        }
      });
      const history = (
        await new OperatorApi(f.service, [f.directory]).readInbox(
          new URLSearchParams({ status: "resolved" }),
        )
      ).data.items.find((i) => i.id === item.id)!;
      assert.equal(history.lifecycle?.status, "resolved");
      assert.equal(f.scripted.state.threadResolves, 1);
    } finally {
      await f.close();
    }
  });

test("approval mode refuses thread actions until the operator approves the exact material", async () => {
  const { f, reply } = await threadWorld("approval");
  try {
    const action = {
      ...reply(),
      target: {
        repositoryId: "R1",
        nodeId: "P7",
        number: 7,
        threadNodeId: "T1",
      },
    };
    assert.equal((await f.threadAction(reply())).success, false);
    const requested = await f.call("cab_request_approval", {
      action: action.kind,
      target: canonicalMaterial(action.target),
      material: action,
    });
    assert.equal(requested.success, true, requested.text);
    const interaction = f.service.coordinationView().readTask(f.taskId)
      .approvals[0];
    assert.ok(interaction);
    await f.terminal(1);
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
    await f.waitTurn(2);
    const approval = {
      interactionId: interaction.interactionId,
      expectedRevision: 2,
    };
    assert.equal(
      (
        await f.threadAction(
          reply("Changed unapproved text"),
          randomUUID(),
          2,
          approval,
        )
      ).success,
      false,
    );
    assert.equal(f.scripted.state.threadReplies, 0);
    const done = await f.threadAction(reply(), randomUUID(), 2, approval);
    assert.equal(done.success, true, done.text);
    assert.equal(f.scripted.state.threadReplies, 1);
    assert.equal(
      (await f.threadAction(reply(), randomUUID(), 2, approval)).success,
      false,
    );
    assert.equal(f.scripted.state.threadReplies, 1);
  } finally {
    await f.close();
  }
});

test("an allowed push publishes the lead's commit to the assigned branch and pr.create targets only that branch", async () => {
  const { f, commit, push, createPr } = await publicationWorld("allow");
  try {
    const sha = commit("one.txt");
    const pushed = await push(sha);
    assert.equal(pushed.success, true, pushed.text);
    const branch = f.service.delivery().taskBranch(f.taskId, "R1")?.branch;
    assert.ok(branch);
    assert.match(pushed.text, new RegExp(branch));
    assert.deepEqual(f.scripted.state.pushes, [
      { branch, commitSha: sha, lease: null },
    ]);
    assert.equal((await createPr("cb/other", sha)).success, false);
    assert.equal(f.scripted.state.created, null);
    const created = await createPr(branch, sha);
    assert.equal(created.success, true, created.text);
    assert.equal(
      (f.scripted.state.created as { head: string } | null)?.head,
      branch,
    );
    // The same branch takes a repair push.
    const repair = commit("two.txt");
    assert.equal((await push(repair)).success, true);
    assert.equal(f.scripted.state.refs[branch], repair);
  } finally {
    await f.close();
  }
});

test("an approval-mode push waits for the operator to approve the exact commit", async () => {
  const { f, commit, push } = await publicationWorld("approval");
  try {
    const sha = commit("one.txt");
    const action = {
      kind: "branch.push",
      target: { repositoryId: "R1" },
      commitSha: sha,
    };
    assert.equal((await push(sha)).success, false);
    assert.deepEqual(f.scripted.state.pushes, []);
    const requested = await f.call("cab_request_approval", {
      action: action.kind,
      target: canonicalMaterial(action.target),
      material: action,
    });
    assert.equal(requested.success, true, requested.text);
    const interaction = f.service.coordinationView().readTask(f.taskId)
      .approvals[0];
    assert.ok(interaction);
    await f.terminal(1);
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
    await f.waitTurn(2);
    const approval = {
      interactionId: interaction.interactionId,
      expectedRevision: 2,
    };
    const other = commit("other.txt");
    assert.equal((await push(other, 2, approval)).success, false);
    assert.deepEqual(f.scripted.state.pushes, []);
    const done = await push(sha, 2, approval);
    assert.equal(done.success, true, done.text);
    assert.equal(f.scripted.state.pushes.length, 1);
  } finally {
    await f.close();
  }
});

/** A pushed commit, then an outside writer moves the branch and the lead's next push records it. */
async function outsideChange(
  world: Awaited<ReturnType<typeof publicationWorld>>,
) {
  const { f, commit, push } = world;
  const first = commit("one.txt");
  assert.equal((await push(first)).success, true);
  const branch = f.service.delivery().taskBranch(f.taskId, "R1")?.branch;
  assert.ok(branch);
  const outside = "5".repeat(40);
  f.scripted.state.refs[branch] = outside;
  const next = commit("two.txt");
  assert.equal((await push(next)).success, false);
  const recorded = f.service.delivery().taskBranch(f.taskId, "R1");
  assert.equal(recorded?.outsideHeadSha, outside);
  return {
    branch,
    first,
    outside,
    next,
    material: {
      branch,
      outsideHeadSha: outside,
      lastPushedSha: first,
    },
  };
}

test("an overwrite of an outside head waits for the operator to approve its exact material, even under an allow grant", async () => {
  const world = await publicationWorld("allow");
  const { f, action, recover, approve } = world;
  try {
    const { branch, outside, next, material } = await outsideChange(world);
    const overwrite = action("branch.force-push", {
      commitSha: next,
      ...material,
    });
    assert.equal((await recover(overwrite, 1)).success, false);
    assert.equal(f.scripted.state.refs[branch], outside);
    const approval = await approve(overwrite, 1);
    // The approval view names GitHub's comparison from the last push to the outside head.
    const shown = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.approvals.at(-1);
    assert.equal(
      shown?.compareUrl,
      `https://github.com/org/repo/compare/${material.lastPushedSha}...${outside}`,
    );
    assert.equal(shown?.compareCodeHost, "github");
    // Other material, or a different commit, is not what was approved.
    const other = action("branch.force-push", {
      commitSha: next,
      ...material,
      outsideHeadSha: "6".repeat(40),
    });
    assert.equal((await recover(other, 2, approval)).success, false);
    const done = await recover(overwrite, 2, approval);
    assert.equal(done.success, true, done.text);
    assert.equal(f.scripted.state.refs[branch], next);
    assert.equal(f.scripted.state.pushes.at(-1)?.lease, outside);
    const recorded = f.service.delivery().taskBranch(f.taskId, "R1");
    assert.equal(recorded?.outsideHeadSha, null);
    assert.equal(recorded?.lastPushedSha, next);
  } finally {
    await f.close();
  }
});

test("an adoption of an outside head waits for the operator to approve its exact material and records the head as the lead's own", async () => {
  const world = await publicationWorld("allow");
  const { f, action, recover, approve } = world;
  try {
    const { branch, outside, material } = await outsideChange(world);
    const adoption = action("branch.adopt", material);
    assert.equal((await recover(adoption, 1)).success, false);
    assert.deepEqual(f.scripted.state.adopts, []);
    const approval = await approve(adoption, 1);
    const done = await recover(adoption, 2, approval);
    assert.equal(done.success, true, done.text);
    assert.deepEqual(f.scripted.state.adopts, [{ branch, commitSha: outside }]);
    const recorded = f.service.delivery().taskBranch(f.taskId, "R1");
    assert.equal(recorded?.outsideHeadSha, null);
    assert.equal(recorded?.lastPushedSha, outside);
    // The approval is spent: the same approval cannot adopt again.
    assert.equal((await recover(adoption, 2, approval)).success, false);
  } finally {
    await f.close();
  }
});

test("a compare link names a verified repository and the outside change only", () => {
  const last = "a".repeat(40),
    outside = "b".repeat(40);
  assert.equal(
    githubCompareUrl("acme/app", last, outside),
    `https://github.com/acme/app/compare/${last}...${outside}`,
  );
  assert.equal(
    githubCompareUrl("acme/app", null, outside),
    `https://github.com/acme/app/commit/${outside}`,
  );
  for (const name of [null, "../app", "acme/..", "acme/app/extra", "a b/c"])
    assert.equal(githubCompareUrl(name, last, outside), null, String(name));
  assert.equal(githubCompareUrl("acme/app", last, absentBranchHead), null);
});

test("a GitLab compare link names the link's verified project path and the outside change only", () => {
  const last = "a".repeat(40),
    outside = "b".repeat(40),
    host = "gitlab.example.com";
  assert.equal(
    gitlabCompareUrl("group/sub/app", last, outside, host),
    `https://${host}/group/sub/app/-/compare/${last}...${outside}`,
  );
  assert.equal(
    gitlabCompareUrl("group/sub/app", null, outside, host),
    `https://${host}/group/sub/app/-/commit/${outside}`,
  );
  for (const path of ["app", "group/../app", "group/./app", "group/app.git"])
    assert.equal(gitlabCompareUrl(path, last, outside, host), null, path);
  assert.equal(
    gitlabCompareUrl("group/app", last, absentBranchHead, host),
    null,
  );
});

test("the configuration read reports each linked repository's code-host requirements, cab's checks and suggestions, and saves them per repository", async (t) => {
  const w = await gitlabWorld(t);
  try {
    const { f } = w;
    const api = new OperatorApi(f.service, [f.directory]);
    const read = async () =>
      (await api.readProjectConfiguration(f.projectId)).data.delivery!;
    const configuration = () => f.service.delivery().configuration(f.projectId);
    // A policy stored with the legacy project-wide list and no repository entries.
    f.service.domain().execute({
      type: "delivery.configure",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: configuration().version,
      mode: "through-merge",
      credentialRef: null,
      grants: configuration().grants,
      requiredChecks: [{ name: "pipeline" }],
      repositories: [],
    });
    assert.deepEqual(configuration().repositories, []);
    const legacy = await read();
    assert.deepEqual(legacy.requiredChecks, [{ name: "pipeline" }]);
    assert.deepEqual(legacy.repositories, [
      {
        repositoryId,
        mergeMethod: null,
        additionalChecks: [{ name: "pipeline" }],
        codeHost: {
          status: "live",
          checks: [],
          allowedMethods: ["merge", "squash"],
        },
        suggestions: [],
        noRequiredChecks: false,
      },
    ]);
    w.remote.state.project = {
      id: 42,
      path_with_namespace: "group/sub/app",
      only_allow_merge_if_pipeline_succeeds: true,
      squash_option: "always",
    };
    assert.deepEqual((await read()).repositories?.[0]?.codeHost, {
      status: "live",
      checks: [{ name: "pipeline" }],
      allowedMethods: ["squash"],
    });
    // The first save with per-repository settings moves the legacy list into the repository's entry.
    const save = (
      expectedVersion: number,
      requiredChecks: Array<Record<string, unknown>>,
    ) =>
      api.execute({
        type: "delivery.configure",
        key: randomUUID(),
        projectId: f.projectId,
        expectedVersion,
        mode: "through-merge",
        grants: configuration().grants,
        requiredChecks: [],
        repositories: [{ repositoryId, mergeMethod: "squash", requiredChecks }],
      });
    await save(legacy.version, legacy.repositories![0]!.additionalChecks);
    assert.equal(configuration().version, legacy.version + 1);
    assert.deepEqual(configuration().requiredChecks, []);
    assert.deepEqual(configuration().repositories, [
      {
        repositoryId,
        mergeMethod: "squash",
        requiredChecks: [{ name: "pipeline" }],
      },
    ]);
    // A command without per-repository settings keeps the saved entries.
    await api.execute({
      type: "delivery.configure",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: legacy.version + 1,
      mode: "through-merge",
      grants: configuration().grants,
      requiredChecks: [{ name: "lint" }],
    });
    assert.deepEqual(configuration().requiredChecks, [{ name: "lint" }]);
    assert.equal(configuration().repositories?.length, 1);
    await save(legacy.version + 2, []);
    // A recorded observation's check names become suggestions for that repository only.
    f.grant(
      { action: "branch.push", mode: "allow" },
      { action: "pr.create", mode: "allow" },
    );
    await opened(w, false);
    await f.service.coordinationView().refreshDelivery(f.taskId);
    assert.deepEqual((await read()).repositories?.[0]?.suggestions, []);
    w.remote.state.project = { id: 42, path_with_namespace: "group/sub/app" };
    const unguarded = (await read()).repositories?.[0];
    assert.deepEqual(unguarded?.suggestions, ["pipeline"]);
    assert.equal(unguarded?.noRequiredChecks, true);
    assert.deepEqual(
      f.service.delivery().checkSuggestions(f.projectId, "43"),
      [],
    );
    // A check the exclusion boundary withholds reads as an opaque row and is kept by reference.
    f.service.domain().execute({
      type: "delivery.configure",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      expectedVersion: configuration().version,
      mode: "through-merge",
      credentialRef: null,
      grants: configuration().grants,
      requiredChecks: [],
      repositories: [
        {
          repositoryId,
          mergeMethod: "squash",
          requiredChecks: [{ name: token }, { name: "visible" }],
        },
      ],
    });
    const withheld = await read();
    assert.equal(JSON.stringify(withheld).includes(token), false);
    const [hidden, visible] = withheld.repositories![0]!.additionalChecks;
    assert.deepEqual(hidden, {
      kind: "unavailable",
      label: "Unavailable saved row",
      savedRow: {
        projectId: f.projectId,
        section: "delivery-checks",
        version: withheld.version,
        index: 0,
        repositoryId,
      },
    });
    assert.ok(hidden && "savedRow" in hidden);
    await save(withheld.version, [
      visible!,
      { savedRow: hidden.savedRow, keep: true },
    ]);
    assert.deepEqual(configuration().repositories?.[0]?.requiredChecks, [
      { name: "visible" },
      { name: token },
    ]);
    // A kept row must name the repository it was read for.
    await assert.rejects(
      save(withheld.version + 1, [
        {
          savedRow: {
            ...hidden.savedRow,
            version: withheld.version + 1,
            repositoryId: "43",
          },
          keep: true,
        },
      ]),
      /invalid-input/,
    );
    // A failing code host leaves the read intact and reports a fixed reason.
    w.remote.state.project = null;
    const failed = (await read()).repositories?.[0];
    assert.deepEqual(failed?.codeHost, {
      status: "unavailable",
      reason: "provider-error",
    });
    assert.equal(failed?.noRequiredChecks, null);
  } finally {
    await w.f.close();
  }
});

test("a repository whose code host has no usable credential reads as credential-missing", async (t) => {
  const w = await gitlabWorld(t, "allow", { credential: false });
  try {
    const read = (
      await new OperatorApi(w.f.service, [
        w.f.directory,
      ]).readProjectConfiguration(w.f.projectId)
    ).data.delivery!;
    assert.deepEqual(read.repositories?.[0]?.codeHost, {
      status: "unavailable",
      reason: "credential-missing",
    });
    assert.equal(read.repositories?.[0]?.noRequiredChecks, null);
  } finally {
    await w.f.close();
  }
});

test("a code-host requirements read that does not answer in time is unavailable with a timeout", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new DeliveryStore(db);
    store.migrate();
    const projectId = randomUUID();
    const coordinator = new DeliveryCoordinator(store, {
      providerFactories: {
        github: () =>
          ({
            repositoryRequirements: () => new Promise(() => {}),
          }) as never,
        gitlab: () => ({}) as never,
      },
      codeHostOf: (_project: string, repositoryId: string) =>
        repositoryId === "42"
          ? { codeHost: "gitlab", host: "gitlab.example.com" }
          : { codeHost: "github", host: "github.com" },
    } as never);
    assert.deepEqual(
      await coordinator.repositoryRequirements(projectId, "R1", 10),
      { status: "unavailable", reason: "timeout" },
    );
    assert.deepEqual(
      await coordinator.repositoryRequirements(projectId, "42", 10),
      { status: "unavailable", reason: "unsupported" },
    );
  } finally {
    db.close();
  }
});

type ReleaseFixture = Awaited<ReturnType<typeof createReleaseDeliveryFixture>>;

/** A through-merge delivery bound to pull request #7 while it targets `stack-lower`; the repository link's base is `main`. */
async function stackedDelivery() {
  const f = await createReleaseDeliveryFixture("through-merge");
  f.linkRepository("main");
  f.scripted.state.baseRef = "stack-lower";
  await f.register();
  return f;
}
const refreshDelivery = (f: ReleaseFixture) =>
  f.service.coordinationView().refreshDelivery(f.taskId);
/** A changed observation wakes the lead; its next turn takes the event, so a held action is held for its own reason. */
async function takeWake(f: ReleaseFixture) {
  const turn = f.runtime.turns;
  await f.terminal(turn);
  await f.waitTurn(turn + 1);
}
const boundDelivery = (f: ReleaseFixture) => {
  const binding = f.service.delivery().delivery(f.taskId);
  assert.ok(binding);
  return binding;
};

test("a PR still targeting another task's branch, as one stacked before stacking was removed, is held before merging", async () => {
  const f = await stackedDelivery();
  try {
    const blockerTaskId = randomUUID();
    f.service.domain().execute({
      type: "task.create",
      actor: "operator",
      key: randomUUID(),
      projectId: f.projectId,
      taskId: blockerTaskId,
      title: "Blocker",
      outcome: "Blocker outcome",
      ready: false,
    });
    f.seedPersistedState((db) =>
      db
        .prepare(
          "INSERT INTO delivery_task_branches (taskId, repositoryId, branch, lastPushedSha, outsideHeadSha, assignedAt) VALUES (?, 'R1', 'stack-lower', NULL, NULL, ?)",
        )
        .run(blockerTaskId, Date.now()),
    );
    const held = await f.merge(randomUUID(), "stack-lower");
    assert.equal(held.success, false);
    assert.match(held.text, /merge-target-is-task-branch/);
    assert.equal(f.scripted.state.writes, 0);
  } finally {
    await f.close();
  }
});

test("a retarget to the repository base after the lower pull request merged is accepted and merges against the new base", async () => {
  const f = await stackedDelivery();
  try {
    assert.equal(boundDelivery(f).acceptedBaseRef, "stack-lower");
    f.scripted.state.baseRef = "main";
    f.scripted.state.lower = { merged: true, open: false };
    await refreshDelivery(f);
    const binding = boundDelivery(f);
    assert.equal(binding.acceptedBaseRef, "main");
    assert.equal(binding.baseChange, null);
    assert.equal(binding.observation.baseRef, "main");
    // The next read finds nothing new, so it does not wake the lead again.
    await refreshDelivery(f);
    assert.equal(boundDelivery(f).revision, binding.revision);
    await takeWake(f);
    // The old base is no longer a base the lead may act on.
    assert.equal((await f.merge(randomUUID(), "stack-lower")).success, false);
    assert.equal(f.scripted.state.writes, 0);
    const merged = await f.merge(randomUUID(), "main");
    assert.equal(merged.success, true, merged.text);
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("a retarget before the lower pull request merged is held, blocks every action, and is accepted once it merges", async () => {
  const f = await stackedDelivery();
  try {
    f.scripted.state.baseRef = "main";
    f.scripted.state.lower = { merged: false, open: true };
    await refreshDelivery(f);
    const held = boundDelivery(f);
    assert.equal(held.acceptedBaseRef, "stack-lower");
    assert.deepEqual(held.baseChange, {
      observedRef: "main",
      reason: "prior-change-request-not-merged",
    });
    await takeWake(f);
    for (const base of ["main", "stack-lower"])
      assert.equal((await f.merge(randomUUID(), base)).success, false, base);
    assert.equal(f.scripted.state.writes, 0);
    // The hold is visible where the operator reads the delivery.
    const read = (
      await new OperatorApi(f.service, [f.directory]).readTask(f.taskId)
    ).data.delivery;
    assert.ok(read?.binding?.mergeBlockers?.includes("pr-base-change-held"));

    f.scripted.state.lower = { merged: true, open: false };
    await refreshDelivery(f);
    const accepted = boundDelivery(f);
    assert.equal(accepted.acceptedBaseRef, "main");
    assert.equal(accepted.baseChange, null);
    // The observation did not change, but lifting the hold is a new revision, so the lead is told.
    assert.ok(accepted.revision > held.revision);
    assert.equal(f.scripted.state.writes, 0);
  } finally {
    await f.close();
  }
});

test("a retarget to any other branch is held even when the lower pull request merged, and clears when the base returns", async () => {
  const f = await stackedDelivery();
  try {
    f.scripted.state.baseRef = "release";
    f.scripted.state.lower = { merged: true, open: false };
    await refreshDelivery(f);
    const held = boundDelivery(f);
    assert.equal(held.acceptedBaseRef, "stack-lower");
    assert.equal(held.baseChange?.reason, "base-not-repository-base");
    await takeWake(f);
    assert.equal((await f.merge(randomUUID(), "release")).success, false);
    assert.equal(f.scripted.state.writes, 0);

    f.scripted.state.baseRef = "stack-lower";
    await refreshDelivery(f);
    assert.equal(boundDelivery(f).baseChange, null);
    assert.equal(boundDelivery(f).acceptedBaseRef, "stack-lower");
  } finally {
    await f.close();
  }
});

test("a lower pull request that is open, from a fork, or merged elsewhere is not a merged base", async () => {
  for (const lower of [
    { merged: true, open: true },
    { merged: true, open: false, headRepo: "R-fork" },
    { merged: true, open: false, headRepo: null },
    { merged: true, open: false, into: "release" },
  ]) {
    const f = await stackedDelivery();
    try {
      f.scripted.state.baseRef = "main";
      f.scripted.state.lower = lower;
      await refreshDelivery(f);
      assert.equal(boundDelivery(f).acceptedBaseRef, "stack-lower");
      assert.ok(boundDelivery(f).baseChange, JSON.stringify(lower));
    } finally {
      await f.close();
    }
  }
});

test("an accepted retarget moves the base of an unsettled pull request action so its read-back confirms", async () => {
  const f = await stackedDelivery();
  try {
    f.scripted.state.unknownEffect = true;
    const operationId = randomUUID();
    assert.equal((await f.merge(operationId, "stack-lower")).success, false);
    assert.equal(f.scripted.state.writes, 1);
    const record = () => f.service.delivery().action(operationId);
    assert.equal(record().state, "uncertain");
    assert.equal(record().acceptedBaseRef, "stack-lower");

    // The write had landed, and the lower pull request merged and retargeted this one.
    f.scripted.state.unknownEffect = false;
    f.scripted.state.merged = true;
    f.scripted.state.baseRef = "main";
    f.scripted.state.lower = { merged: true, open: false };
    await refreshDelivery(f);
    assert.equal(record().acceptedBaseRef, "main");
    // The request, and with it its digest, never changes.
    assert.deepEqual(
      (record().request.action.target as { baseRef?: string }).baseRef,
      "stack-lower",
    );
    await refreshDelivery(f);
    assert.equal(record().state, "confirmed-success");
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

/** A through-merge delivery whose merge write the scripted code host answers with `put`, then each poll in `polls`. */
async function asyncMerge(
  put: Partial<
    ReturnType<typeof scriptedDeliveryProvider>["state"]["mergeAsync"]["put"]
  >,
  polls: ReturnType<
    typeof scriptedDeliveryProvider
  >["state"]["mergeAsync"]["polls"] = [],
) {
  const f = await createReleaseDeliveryFixture("through-merge");
  await f.register();
  Object.assign(f.scripted.state.mergeAsync.put, put);
  f.scripted.state.mergeAsync.polls = polls;
  const operationId = randomUUID();
  const action = () => {
    const record = f.service.delivery().action(operationId);
    return {
      state: record.state,
      reason: record.observation?.reason ?? null,
      mergeRequest: record.observation?.mergeRequest ?? null,
      hostReason: record.observation?.hostReason ?? null,
    };
  };
  return { f, operationId, action, merge: () => f.merge(operationId) };
}
const merge = {
  body: { sha: "1".repeat(40), merge_method: "squash", bypass_rules: false },
};

test("a merge accepted as pending is polled to merged and the write is sent once", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({ http: 202, status: "pending" }, [
    { status: "pending" },
    { status: "merged" },
  ]);
  try {
    assert.equal((await send()).success, false);
    assert.deepEqual(f.scripted.state.mergeBodies, [merge.body]);
    // The write's own read-back polled once and found it still pending.
    assert.deepEqual(action(), {
      state: "uncertain",
      reason: "provider-merge-pending",
      mergeRequest: { uuid: "u-1", status: "pending" },
      hostReason: null,
    });
    await refreshDelivery(f);
    // The poll said merged; only the pull request read proves it.
    await refreshDelivery(f);
    assert.equal(action().state, "confirmed-success");
    assert.equal(f.scripted.state.writes, 1);
    assert.deepEqual(f.scripted.state.polled, ["u-1", "u-1"]);
    assert.equal(f.service.domain().task(f.taskId).state, "open");
  } finally {
    await f.close();
  }
});

test("an enqueued merge is settled by the pull request, and a dequeued one is a failure", async () => {
  for (const outcome of ["merged", "dequeued"] as const) {
    const {
      f,
      action,
      merge: send,
    } = await asyncMerge({ http: 202, status: "enqueued" }, []);
    try {
      assert.equal((await send()).success, false);
      assert.deepEqual(action(), {
        state: "uncertain",
        reason: "provider-merge-enqueued",
        mergeRequest: { status: "enqueued" },
        hostReason: null,
      });
      await refreshDelivery(f);
      assert.equal(action().state, "uncertain", "an open pull request waits");
      if (outcome === "merged") f.scripted.state.merged = true;
      else f.scripted.state.closed = true;
      await refreshDelivery(f);
      assert.equal(
        action().reason,
        outcome === "merged" ? null : "provider-merge-dequeued",
      );
      assert.equal(
        action().state,
        outcome === "merged" ? "confirmed-success" : "confirmed-failure",
      );
      // Enqueued is final: the request id is never polled.
      assert.deepEqual(f.scripted.state.polled, []);
      assert.equal(f.scripted.state.writes, 1);
    } finally {
      await f.close();
    }
  }
});

test("a failed merge records the code host's reason", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({ http: 202, status: "pending" }, [
    { status: "failed", message: "Required status check is failing" },
  ]);
  try {
    assert.equal((await send()).success, false);
    assert.deepEqual(action(), {
      state: "confirmed-failure",
      reason: "provider-merge-failed",
      mergeRequest: { uuid: "u-1", status: "failed" },
      hostReason: "Required status check is failing",
    });
    assert.equal(f.scripted.state.writes, 1);
    await refreshDelivery(f);
    assert.equal(action().state, "confirmed-failure");
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("a code host reason is bounded", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({
    http: 200,
    status: "failed",
    message: "x".repeat(900),
  });
  try {
    await send();
    assert.equal(action().hostReason?.length, 500);
  } finally {
    await f.close();
  }
});

test("an expired merge request is resolved by the merged pull request, or held as unknown and never sent again across a restart", async () => {
  const merged = await asyncMerge({ http: 202, status: "pending" }, [
    "expired",
  ]);
  try {
    await merged.merge();
    assert.equal(merged.action().reason, "provider-merge-outcome-unknown");
    merged.f.scripted.state.merged = true;
    await refreshDelivery(merged.f);
    assert.equal(merged.action().state, "confirmed-success");
    assert.equal(merged.f.scripted.state.writes, 1);
  } finally {
    await merged.f.close();
  }
  const unmerged = await asyncMerge({ http: 202, status: "pending" }, [
    "expired",
  ]);
  try {
    await unmerged.merge();
    assert.deepEqual(unmerged.action(), {
      state: "uncertain",
      reason: "provider-merge-outcome-unknown",
      mergeRequest: { uuid: "u-1", status: "pending" },
      hostReason: null,
    });
    // Replaying the operation does not send it again either.
    assert.equal((await unmerged.merge()).success, false);
    assert.equal(unmerged.f.scripted.state.writes, 1);
    await unmerged.f.service.stopTask(unmerged.f.taskId);
    await until(
      () => !unmerged.f.service.list().some((i) => i.state === "running"),
      "uncertain Stop",
    );
    await unmerged.f.reopen();
    await refreshDelivery(unmerged.f);
    assert.equal(unmerged.action().reason, "provider-merge-outcome-unknown");
    assert.equal(unmerged.f.scripted.state.writes, 1);
    assert.equal(
      unmerged.f.service.domain().task(unmerged.f.taskId).state,
      "open",
    );
  } finally {
    await unmerged.f.close();
  }
});

test("a conflict naming a pending merge request resolves against that request", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({}, [{ status: "merged" }]);
  try {
    f.scripted.state.mergeAsync.conflict = "u-existing";
    assert.equal((await send()).success, false);
    assert.deepEqual(action().mergeRequest, {
      uuid: "u-existing",
      status: "merged",
    });
    assert.deepEqual(f.scripted.state.polled, ["u-existing"]);
    await refreshDelivery(f);
    assert.equal(action().state, "confirmed-success");
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("an unreadable poll keeps the merge request id for the next pass", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({ http: 202, status: "pending" }, [
    { status: "pending" },
  ]);
  try {
    await send();
    f.scripted.state.outage = true;
    await refreshDelivery(f).catch(() => {});
    assert.equal(action().state, "uncertain");
    assert.equal(action().mergeRequest?.uuid, "u-1");
    f.scripted.state.outage = false;
    f.scripted.state.mergeAsync.polls = [{ status: "merged" }];
    f.scripted.state.polled.length = 0;
    await refreshDelivery(f);
    await refreshDelivery(f);
    assert.equal(action().state, "confirmed-success");
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("a merge request id survives a failed read straight after the write, so a later failure is still recorded", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({ http: 202, status: "pending" }, [
    { status: "failed", message: "Required status check is failing" },
  ]);
  try {
    // Every read after the write fails: only the write's own answer holds the request id.
    f.scripted.state.failReadsAfterWrite = true;
    assert.equal((await send()).success, false);
    assert.equal(action().state, "uncertain");
    assert.equal(action().mergeRequest?.uuid, "u-1");
    f.scripted.state.failReadsAfterWrite = false;
    await refreshDelivery(f);
    assert.deepEqual(action(), {
      state: "confirmed-failure",
      reason: "provider-merge-failed",
      mergeRequest: { uuid: "u-1", status: "failed" },
      hostReason: "Required status check is failing",
    });
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("an already merged answer carries a commit and no request id, and the pull request confirms it", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({
    http: 200,
    status: "merged",
  });
  try {
    assert.equal((await send()).success, true);
    assert.deepEqual(action(), {
      state: "confirmed-success",
      reason: null,
      mergeRequest: null,
      hostReason: null,
    });
    assert.equal(f.scripted.state.writes, 1);
    assert.deepEqual(f.scripted.state.polled, []);
  } finally {
    await f.close();
  }
});

test("a merged answer the pull request does not show yet has no id to poll, so it waits for the pull request and never writes again", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({
    http: 200,
    status: "merged",
    lagging: true,
  });
  try {
    assert.equal((await send()).success, false);
    assert.deepEqual(action(), {
      state: "uncertain",
      reason: "provider-merge-outcome-unknown",
      mergeRequest: { status: "merged" },
      hostReason: null,
    });
    await refreshDelivery(f);
    assert.equal(action().state, "uncertain");
    f.scripted.state.merged = true;
    await refreshDelivery(f);
    assert.equal(action().state, "confirmed-success");
    assert.equal(f.scripted.state.writes, 1);
    assert.deepEqual(f.scripted.state.polled, []);
  } finally {
    await f.close();
  }
});

test("a poll that merged carries a commit and no id, and the recorded id is kept", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({ http: 202, status: "pending" }, [
    { status: "pending" },
    { status: "merged" },
  ]);
  try {
    await send();
    await refreshDelivery(f);
    assert.deepEqual(action().mergeRequest, { uuid: "u-1", status: "merged" });
    await refreshDelivery(f);
    assert.equal(action().state, "confirmed-success");
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("a failed answer with only a message is a confirmed failure that records it", async () => {
  const {
    f,
    action,
    merge: send,
  } = await asyncMerge({
    http: 200,
    status: "failed",
    message: "Merge conflict",
  });
  try {
    await send();
    assert.deepEqual(action(), {
      state: "confirmed-failure",
      reason: "provider-merge-failed",
      mergeRequest: { status: "failed" },
      hostReason: "Merge conflict",
    });
    assert.equal(f.scripted.state.writes, 1);
  } finally {
    await f.close();
  }
});

test("a pull request that moved off the merge target never confirms it, but its recorded merge request can still fail", async () => {
  const failing = await asyncMerge({ http: 202, status: "pending" }, [
    { status: "pending" },
    { status: "failed", message: "Head branch was modified" },
  ]);
  try {
    await failing.merge();
    assert.equal(failing.action().state, "uncertain");
    failing.f.scripted.state.head = "3".repeat(40);
    await refreshDelivery(failing.f);
    assert.deepEqual(failing.action(), {
      state: "confirmed-failure",
      reason: "provider-merge-failed",
      mergeRequest: { uuid: "u-1", status: "failed" },
      hostReason: "Head branch was modified",
    });
    assert.equal(failing.f.scripted.state.writes, 1);
  } finally {
    await failing.f.close();
  }
  for (const poll of [
    { status: "pending" },
    { status: "merged" },
    "expired",
  ] as const) {
    const waiting = await asyncMerge({ http: 202, status: "pending" }, [
      { status: "pending" },
      poll,
    ]);
    try {
      await waiting.merge();
      waiting.f.scripted.state.head = "3".repeat(40);
      await refreshDelivery(waiting.f);
      // Merged by the poll, but at a head this action never named: not a confirmation.
      assert.equal(waiting.action().state, "uncertain", JSON.stringify(poll));
      assert.equal(waiting.action().mergeRequest?.uuid, "u-1");
      assert.equal(waiting.f.scripted.state.writes, 1);
    } finally {
      await waiting.f.close();
    }
  }
});

/** A through-merge task whose own PR #7, from its task branch, is behind a base an up-to-date rule protects. */
async function behindTaskPr() {
  const w = await publicationWorld("allow", undefined, {
    deliveryMode: "through-merge",
  });
  const state = w.f.scripted.state;
  const sha = w.commit("one.txt");
  assert.equal((await w.push(sha)).success, true);
  const branch = w.f.service.delivery().taskBranch(w.f.taskId, "R1")?.branch;
  assert.ok(branch);
  state.headRef = branch;
  state.head = sha;
  const created = await w.createPr(branch, sha);
  assert.equal(created.success, true, created.text);
  state.strict = true;
  state.mergeStateStatus = "BEHIND";
  state.baseTip = "3".repeat(40);
  await refreshDelivery(w.f);
  assert.deepEqual(
    w.f.service.delivery().delivery(w.f.taskId)?.observation.mergeBlockers,
    ["strict-head-behind"],
  );
  const update = (operationId = randomUUID()) =>
    w.f.call("cab_external_action", {
      operationId,
      action: {
        kind: "pr.update-branch",
        target: {
          repositoryId: "R1",
          nodeId: "P7",
          number: 7,
          headRef: branch,
          baseRef: "main",
          expectedHeadSha: sha,
        },
      },
    });
  const grantUpdate = () =>
    w.f.grant(
      { action: "branch.push", mode: "allow" },
      { action: "pr.create", mode: "allow" },
      { action: "pr.update-branch", mode: "allow" },
      { action: "pr.merge", mode: "allow" },
    );
  return { ...w, state, sha, branch, update, grantUpdate };
}

test("pr.update-branch needs a grant, then moves the binding and the task branch to the host's new head", async () => {
  const w = await behindTaskPr();
  try {
    const denied = await w.update();
    assert.equal(denied.success, false);
    assert.match(denied.text, /denied by project policy/);
    assert.equal(w.state.updateBranch.writes, 0);
    w.grantUpdate();
    const operationId = randomUUID();
    // GitHub accepts the request and updates the branch later.
    assert.equal((await w.update(operationId)).success, false);
    const pending = w.f.service.delivery().action(operationId);
    assert.equal(pending.state, "uncertain");
    assert.equal(pending.observation?.reason, "provider-update-branch-pending");
    w.f.scripted.applyUpdate();
    await refreshDelivery(w.f);
    assert.equal(
      w.f.service.delivery().action(operationId).state,
      "confirmed-success",
    );
    assert.equal(w.state.updateBranch.writes, 1);
    const head = w.state.updateBranch.head;
    assert.equal(
      w.f.service.delivery().action(operationId).observation?.receipt?.headSha,
      head,
    );
    assert.equal(
      w.f.service.delivery().delivery(w.f.taskId)?.observation.headSha,
      head,
    );
    const branch = w.f.service.delivery().taskBranch(w.f.taskId, "R1");
    assert.equal(branch?.lastPushedSha, head);
    assert.equal(branch?.outsideHeadSha, null);
    assert.ok(
      !w.f.service
        .delivery()
        .completionBlockers(w.f.taskId, 1)
        .includes("task-branch-outside-change"),
    );
    // The old head is no longer the delivery's: a merge naming it is refused before any write.
    const stale = await w.f.call("cab_external_action", {
      operationId: randomUUID(),
      action: {
        kind: "pr.merge",
        target: {
          repositoryId: "R1",
          nodeId: "P7",
          number: 7,
          headRef: w.branch,
          baseRef: "main",
          expectedHeadSha: w.sha,
        },
        method: "squash",
        reviewedResultIds: [],
      },
    });
    assert.equal(stale.success, false);
    assert.equal(w.state.writes, 0);
    // Not behind any more: a second update is refused before any write.
    assert.equal((await w.update()).success, false);
    assert.equal(w.state.updateBranch.writes, 1);
  } finally {
    await w.f.close();
  }
});

test("a head that is not GitHub's update ends a pending pr.update-branch and is recorded as an outside change", async () => {
  const w = await behindTaskPr();
  try {
    w.grantUpdate();
    const operationId = randomUUID();
    await w.update(operationId);
    assert.equal(w.f.service.delivery().action(operationId).state, "uncertain");
    // Someone pushes on top of the old head before GitHub's update runs.
    const outside = "6".repeat(40);
    w.state.parents[outside] = [w.sha];
    w.state.head = outside;
    w.state.refs[w.branch] = outside;
    await refreshDelivery(w.f);
    const record = w.f.service.delivery().action(operationId);
    assert.equal(record.state, "confirmed-failure");
    assert.equal(
      record.observation?.reason,
      "provider-update-branch-superseded",
    );
    await refreshDelivery(w.f);
    const branch = w.f.service.delivery().taskBranch(w.f.taskId, "R1");
    assert.equal(branch?.lastPushedSha, w.sha);
    assert.equal(branch?.outsideHeadSha, outside);
  } finally {
    await w.f.close();
  }
});

test("a pr.update-branch whose response is lost records no outside head and is confirmed from readback after restart", async () => {
  const w = await behindTaskPr();
  try {
    w.grantUpdate();
    w.state.updateBranch.lostResponse = true;
    w.state.commitsUnavailable = true;
    const operationId = randomUUID();
    assert.equal((await w.update(operationId)).success, false);
    assert.equal(w.f.service.delivery().action(operationId).state, "uncertain");
    // A periodic read sees the host's new head before the action is proved: not an outside push.
    await refreshDelivery(w.f);
    assert.equal(
      w.f.service.delivery().delivery(w.f.taskId)?.observation.headSha,
      w.state.updateBranch.head,
    );
    assert.equal(
      w.f.service.delivery().taskBranch(w.f.taskId, "R1")?.outsideHeadSha,
      null,
    );
    w.state.commitsUnavailable = false;
    await w.f.service.stopTask(w.f.taskId);
    await until(
      () => !w.f.service.list().some((i) => i.state === "running"),
      "lost-update stop",
    );
    await w.f.reopen();
    await refreshDelivery(w.f);
    assert.equal(
      w.f.service.delivery().action(operationId).state,
      "confirmed-success",
    );
    assert.equal(w.state.updateBranch.writes, 1);
    const branch = w.f.service.delivery().taskBranch(w.f.taskId, "R1");
    assert.equal(branch?.lastPushedSha, w.state.updateBranch.head);
    assert.equal(branch?.outsideHeadSha, null);
  } finally {
    await w.f.close();
  }
});

test("a merge refused because the head moved is retryable, leaves no standing blocker, and the new head governs", async () => {
  const moved = await asyncMerge({});
  try {
    moved.f.scripted.state.mergeAsync.refuse = {
      status: 409,
      head: "3".repeat(40),
    };
    assert.equal((await moved.merge()).success, false);
    const record = moved.f.service.delivery().action(moved.operationId);
    assert.equal(record.state, "confirmed-failure");
    assert.equal(record.observation?.reason, "merge-target-moved");
    assert.equal(record.observation?.retryable, true);
    assert.deepEqual(
      moved.f.service.delivery().actionBlockers(moved.f.taskId),
      [],
    );
    // The re-attempt re-reads the gate: the head it named moved, so nothing is sent again.
    await refreshDelivery(moved.f);
    const again = moved.f.service.delivery().action(moved.operationId);
    assert.equal(again.state, "confirmed-failure");
    assert.equal(again.observation?.reason, "provider-preflight-held");
    assert.notEqual(again.observation?.retryable, true);
    assert.equal(moved.f.scripted.state.writes, 1);
    assert.equal(
      moved.f.service.delivery().delivery(moved.f.taskId)?.observation.headSha,
      "3".repeat(40),
    );
    assert.deepEqual(
      moved.f.service.delivery().actionBlockers(moved.f.taskId),
      [],
    );
  } finally {
    await moved.f.close();
  }
  // Only the base moved: the gate still passes, so the same head is merged.
  const base = await asyncMerge({});
  try {
    base.f.scripted.state.mergeAsync.refuse = { status: 405 };
    assert.equal((await base.merge()).success, false);
    assert.equal(base.action().reason, "merge-target-moved");
    await refreshDelivery(base.f);
    assert.equal(base.action().state, "confirmed-success");
    assert.equal(base.f.scripted.state.writes, 2);
    assert.deepEqual(base.f.scripted.state.mergeBodies, [
      merge.body,
      merge.body,
    ]);
  } finally {
    await base.f.close();
  }
});

test("delivery tool failures name the invalid field, the refusal category and cab's reason", async () => {
  const { f, reply, resolve } = await threadWorld(null);
  const responses: string[] = [];
  const failed = async (result: { success: boolean; text: string }) => {
    assert.equal(result.success, false, result.text);
    responses.push(result.text);
    return result.text;
  };
  try {
    const actionCount = () =>
      f.readDb(
        (db) =>
          (
            db.prepare("SELECT COUNT(*) AS n FROM delivery_actions").get() as {
              n: number;
            }
          ).n,
      );
    const before = actionCount();
    const slug = await failed(
      await f.call("cab_external_action", {
        operationId: "publish-cb-permitted-agents-6d1dc6c2",
        action: { kind: "branch.push", target: { repositoryId: "R1" } },
      }),
    );
    assert.match(slug, /^Invalid arguments: operationId: Invalid UUID/);
    assert.equal(actionCount(), before);
    const branch = await failed(
      await f.call("cab_external_action", {
        operationId: randomUUID(),
        action: {
          kind: "branch.push",
          target: { repositoryId: "R1", branch: "cb/mine" },
        },
      }),
    );
    assert.match(branch, /^Invalid arguments: action\.target: .*"branch"/);
    assert.equal(actionCount(), before);
    const register = await failed(
      await f.call("cab_register_pr", {
        repositoryId: "R1",
        prNumber: 0,
        expectedPrNodeId: "P7",
        expectedHeadSha: f.scripted.state.head,
      }),
    );
    assert.match(register, /^Invalid arguments: prNumber: /);

    // A stale head the agent sent is a refusal it can correct.
    const changed = await failed(
      await f.call("cab_register_pr", {
        repositoryId: "R1",
        prNumber: 7,
        expectedPrNodeId: "P7",
        expectedHeadSha: "f".repeat(40),
      }),
    );
    assert.equal(
      changed,
      "Refused by policy: PR registration material changed",
    );
    // A provider failure is fixed text that discloses nothing the provider said.
    f.scripted.state.outage = true;
    const outage = await failed(
      await f.call("cab_register_pr", {
        repositoryId: "R1",
        prNumber: 7,
        expectedPrNodeId: "P7",
        expectedHeadSha: f.scripted.state.head,
      }),
    );
    assert.doesNotMatch(outage, /scripted provider/);
    assert.equal(outage, deliveryInternalFailureText);
    f.scripted.state.outage = false;

    const refused = await failed(await f.threadAction(reply()));
    assert.match(refused, /denied \(delivery-authority-denied\)/);
    assert.match(
      refused,
      /Refused by policy: External action denied by project policy$/,
    );

    f.grant(
      { action: "pr.thread.reply", mode: "approval" },
      { action: "pr.thread.resolve", mode: "allow" },
    );
    const approval = await failed(await f.threadAction(reply()));
    assert.match(
      approval,
      /Approval required: Exact material approval required\. Request approval with cab_request_approval, then send the action again with its approval and a new operationId/,
    );

    f.scripted.state.lostThreadResolve = true;
    await failed(await f.threadAction(resolve("C1")));
    const held = await failed(await f.threadAction(resolve("C1")));
    assert.match(
      held,
      /Held: External action outcome is unknown; Refresh delivery or check the action\. The operator was notified in the Inbox\. Stop and do not raise a question\./,
    );
    assert.doesNotMatch(held, /Refused by policy/);

    for (const text of responses) {
      assert.doesNotMatch(text, /rejected or held/);
      assert.ok(!text.includes(f.directory), text);
      assert.doesNotMatch(text, /SYNTHETIC_SOURCE/);
      assert.ok(text.length <= 1000, text);
    }
  } finally {
    await f.close();
  }
});

test("delivery failure text caps validation and never echoes values or untyped messages", () => {
  assert.equal(
    deliveryToolFailureText(new DeliveryHoldError("Task is held")),
    "Held: Task is held. Once it clears, send the action again with a new operationId; the operator resolves a task hold.",
  );
  const parsed = z
    .object({ a: z.string(), b: z.string(), c: z.string(), d: z.string() })
    .strict()
    .safeParse({ a: "ghp_secret", b: 1, c: 2, d: 3, extra: "/private/path" });
  assert.equal(parsed.success, false);
  // A provider payload's ZodError is not the agent's input to fix.
  assert.equal(
    deliveryToolFailureText(parsed.error),
    deliveryInternalFailureText,
  );
  const text = deliveryToolFailureText(
    new DeliveryArgumentsError(parsed.error),
  );
  assert.ok(text.length <= 500);
  assert.equal(text.split("; ").length, 3);
  const long = z
    .object({})
    .strict()
    .safeParse({ ["k".repeat(2000)]: 1 });
  assert.equal(long.success, false);
  assert.equal(
    deliveryToolFailureText(new DeliveryArgumentsError(long.error)).length,
    500,
  );
  assert.doesNotMatch(text, /ghp_secret|\/private\/path/);
  assert.equal(
    deliveryToolFailureText(new Error("token ghp_secret at /private/path")),
    deliveryInternalFailureText,
  );
});

test("cab_external_action describes the operationId and branch.push contract", () => {
  const description = coordinationTools.find(
    (t) => t.name === "cab_external_action",
  )?.description;
  assert.match(
    description ?? "",
    /operationId: a fresh UUID v4 for every request, even after a refusal/,
  );
  assert.match(
    description ?? "",
    /branch\.push takes only target\.repositoryId/,
  );
});
