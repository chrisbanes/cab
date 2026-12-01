import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { command, refusedInitial } from "../fixtures/refused-turn.js";
import {
  unstackFixtureRecord,
  unstackFixtureRow,
} from "../fixtures/unstack-journal.js";

/**
 * A database from the build before stacking was removed: stacking is on for the project, the
 * task is stacked on an open blocker with a restack pending, and the Inbox shows the stacked
 * blocker's failure. A second dependent was unstacked by the operator, which retired its edge.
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
  db.close();
  return { f, blockerTaskId, unstackedTaskId, interventionId };
}

test("upgrading settles a stacked task as an ordinary dependent and keeps its history readable", async () => {
  const { f, blockerTaskId, unstackedTaskId, interventionId } =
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
    const db = (service as unknown as { db: DatabaseSync }).db;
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
