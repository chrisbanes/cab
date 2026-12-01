import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { transaction } from "../../src/core/store.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { command, refusedInitial } from "../fixtures/refused-turn.js";
import {
  unstackFixtureRecord,
  unstackFixtureRow,
} from "../fixtures/unstack-journal.js";

/**
 * A database from the build before stacking was removed: stacking is on for the project, the
 * task is stacked on an open blocker with a restack pending, and the Inbox shows the stacked
 * blocker's failure. A second dependent was unstacked by the operator, which retired its edge,
 * and the stacked task has an Unstack that never finished and a stacked create whose stack link
 * never finished. The rows are written into the current schema: stacking left the schema as it
 * was, so no migration runs.
 */
async function databaseWithStackedTask() {
  const f = await refusedInitial();
  const blockerTaskId = randomUUID();
  command(f.service, {
    type: "task.create",
    projectId: f.projectId,
    taskId: blockerTaskId,
    title: "Blocker",
    outcome: "Blocker outcome",
    ready: true,
  });
  command(f.service, {
    type: "dependency.add",
    projectId: f.projectId,
    taskId: f.taskId,
    blockerTaskId,
    expectedVersion: Number(f.service.domain().task(f.taskId).version),
  });
  const unstackedTaskId = randomUUID();
  command(f.service, {
    type: "task.create",
    projectId: f.projectId,
    taskId: unstackedTaskId,
    title: "Unstacked",
    outcome: "Unstacked outcome",
    ready: true,
  });
  command(f.service, {
    type: "dependency.add",
    projectId: f.projectId,
    taskId: unstackedTaskId,
    blockerTaskId,
    expectedVersion: 1,
  });
  await f.service.stop();
  const db = new DatabaseSync(join(f.root, "data", "standalone.sqlite"));
  db.prepare(
    "INSERT INTO project_stacking (projectId, enabled) VALUES (?, 1)",
  ).run(f.projectId);
  db.prepare(
    `INSERT INTO stacked_dependencies (taskId, blockerTaskId, repositoryId, parentHead,
      settledHead, restack, restackFromSha, restackSeq, recordedAt)
      VALUES (?, ?, 'R1', ?, ?, 'pending', ?, 1, ?)`,
  ).run(
    f.taskId,
    blockerTaskId,
    "b".repeat(40),
    "a".repeat(40),
    "c".repeat(40),
    Date.now(),
  );
  const interventionId = `intervention:${f.taskId}:${randomUUID()}`;
  db.prepare(
    `INSERT INTO inbox_lifecycle (id, taskId, kind, sourceKey, dataJson, status, revision, createdAt)
      VALUES (?, ?, 'intervention', ?, ?, 'actionable', 1, ?)`,
  ).run(
    interventionId,
    f.taskId,
    `stack-failure:${JSON.stringify([f.taskId, blockerTaskId, "R1"])}:${randomUUID()}`,
    JSON.stringify({ code: "stacked-blocker-failed" }),
    Date.now(),
  );
  const { seq } = db
    .prepare(
      "SELECT seq FROM task_dependency_records WHERE taskId = ? AND blockerTaskId = ?",
    )
    .get(unstackedTaskId, blockerTaskId) as { seq: number };
  const unstack = unstackFixtureRow(
    unstackFixtureRecord({
      projectId: f.projectId,
      taskId: unstackedTaskId,
      blockerTaskId,
      operationId: randomUUID(),
      seq,
    }),
  );
  db.prepare(
    "INSERT INTO delivery_unstack_operations VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(...Object.values(unstack));
  const unfinished = unstackFixtureRow(
    unstackFixtureRecord(
      {
        projectId: f.projectId,
        taskId: f.taskId,
        blockerTaskId,
        operationId: randomUUID(),
        seq: 1,
      },
      "unstack-attempting",
    ),
  );
  db.prepare(
    "INSERT INTO delivery_unstack_operations VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(...Object.values(unfinished));
  const createId = randomUUID(),
    receipt = { nodeId: "P8", number: 8, headSha: "d".repeat(40) },
    blocker = {
      blockerTaskId,
      repositoryId: "R1",
      blockerBranch: "cab/blocker",
      blockerPrNodeId: "P7",
      blockerPrNumber: 7,
    };
  db.prepare("INSERT INTO delivery_actions VALUES (?,?,?,?)").run(
    createId,
    f.taskId,
    "e".repeat(64),
    JSON.stringify({
      operationId: createId,
      request: {
        operationId: createId,
        action: {
          kind: "pr.create",
          target: {
            repositoryId: "R1",
            baseRef: "cab/blocker",
            headRef: "cab/dependent",
            expectedHeadSha: receipt.headSha,
          },
          title: "Dependent",
          body: "",
          draft: false,
        },
      },
      binding: {
        projectId: f.projectId,
        taskId: f.taskId,
        taskVersion: 1,
        assignmentId: f.assignmentId,
        assignmentVersion: 1,
        workId: f.workId,
        workRevision: 1,
        conversationRevision: 1,
      },
      policyVersion: 1,
      state: "uncertain",
      attempts: 1,
      beforeState: null,
      observation: {
        state: "uncertain",
        reason: "stack-link-pending",
        receipt,
      },
      stackCreate: { ...blocker, blockerHeadSha: "b".repeat(40) },
      stackLink: {
        identity: {
          ...blocker,
          dependentPrNodeId: receipt.nodeId,
          dependentPrNumber: receipt.number,
        },
        phase: "link-attempting",
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }),
  );
  // The database comes from before agents delivered themselves, so that upgrade runs too.
  db.prepare(
    "DELETE FROM delivery_migrations WHERE migrationId='guarded-bindings-agent-owned-v1'",
  ).run();
  db.close();
  return { f, blockerTaskId, unstackedTaskId, interventionId, createId };
}

test("upgrading settles a stacked task as an ordinary dependent and keeps its history readable", async () => {
  const { f, blockerTaskId, unstackedTaskId, interventionId, createId } =
    await databaseWithStackedTask();
  const service = f.makeService();
  try {
    await service.start();
    // The stacked dependency is now a plain one: the task waits until its blocker is Done.
    const { reasons } = service.domain().admission(f.taskId);
    assert.ok(reasons.includes("local-dependency"), reasons.join());
    assert.ok(!reasons.some((r) => r.startsWith("stacked-")), reasons.join());
    // An edge a confirmed Unstack retired still does not hold its dependent.
    assert.ok(
      !service
        .domain()
        .admission(unstackedTaskId)
        .reasons.includes("local-dependency"),
    );
    // The unfinished stacked create is settled by the agent-delivery upgrade and never sent;
    // nothing holds the task for it.
    await service.coordinationView().refreshDelivery(f.taskId);
    const create = service.delivery().action(createId);
    assert.equal(create.state, "confirmed-failure");
    assert.equal(create.observation?.reason, "agent-delivery-removed");
    // The unfinished Unstack is history: it holds no action and no project archive.
    assert.deepEqual(service.delivery().actionBlockers(f.taskId), []);
    const db = (service as unknown as { db: DatabaseSync }).db;
    assert.ok(
      !transaction(db, () =>
        service.domain().projectArchiveBlockersWithinTransaction(f.projectId),
      ).some((b) => b.kind === "delivery-action"),
    );
    // The failure the Inbox showed is resolved, and stays readable as resolved.
    service.reconcileInbox();
    const intervention = service.inboxLifecycle().get(interventionId);
    assert.equal(intervention?.status, "resolved");
    const api = new OperatorApi(service);
    const detail = (await api.readTask(f.taskId)).data;
    assert.equal(detail.task.id, f.taskId);
    assert.equal("stack" in detail, false);
    const configuration = (await api.readProjectConfiguration(f.projectId))
      .data;
    assert.equal("stacking" in configuration, false);
    // The stacking records stay as history; nothing reads them for admission.
    assert.deepEqual(
      db
        .prepare("SELECT taskId, blockerTaskId FROM stacked_dependencies")
        .all()
        .map((row) => ({ ...row })),
      [{ taskId: f.taskId, blockerTaskId }],
    );
    // Once the blocker is Done, the dependency no longer holds.
    command(service, {
      type: "task.configure",
      projectId: f.projectId,
      taskId: blockerTaskId,
      expectedVersion: Number(service.domain().task(blockerTaskId).version),
      state: "done",
    });
    assert.ok(
      !service
        .domain()
        .admission(f.taskId)
        .reasons.includes("local-dependency"),
    );
  } finally {
    await service.stop();
    rmSync(f.root, { recursive: true, force: true });
  }
});
