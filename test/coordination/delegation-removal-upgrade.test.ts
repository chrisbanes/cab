import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { delegationRemovedReason } from "../../src/core/delegate-withdrawal.js";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import { readStartupState } from "../../src/standalone/startup-snapshot.js";
import { refusedInitial } from "../fixtures/refused-turn.js";
import { until } from "../fixtures/until.js";

const leftoverEnv = "CAB_LEFTOVER_ROUTE_REF";

/**
 * A database from the build before delegation was removed: its withdrawal records allow only
 * the operator and the lead, routing kept a credential reference, and the lead has two open
 * delegates, one nested in the other, beside one that completed.
 */
async function databaseWithOpenDelegates() {
  const f = await refusedInitial();
  await f.service.stop();
  const db = new DatabaseSync(join(f.root, "data", "standalone.sqlite"));
  const stored = (
    db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='assignment_withdrawals'",
      )
      .get() as { sql: string }
  ).sql;
  db.exec(`DROP TABLE assignment_withdrawals;
    ${stored.replace("'operator','lead','cab'", "'operator','lead'")};
    UPDATE startup_migration_level SET level = 39;
    UPDATE project_routing SET enabled = 1, credentialRef = 'env:${leftoverEnv}';`);
  const insert = (requester: string, state: string) => {
    const id = randomUUID();
    db.prepare(`INSERT INTO domain_assignments
      (id, taskId, projectId, version, profileId, profileRevision, instructionsRevision,
        brief, resultDestination, requesterAssignmentId, resultRecipientAssignmentId,
        resultRecipientDisposition, state)
      SELECT ?, taskId, projectId, 1, profileId, profileRevision, instructionsRevision,
        'Delegated work', 'requester', ?, ?, 'resolved', ?
      FROM domain_assignments WHERE id = ?`).run(
      id,
      requester,
      requester,
      state,
      f.assignmentId,
    );
    db.prepare(
      "INSERT INTO coordination_delegations (assignmentId, delegatedAt) VALUES (?, ?)",
    ).run(id, Date.now());
    return id;
  };
  const parent = insert(f.assignmentId, "pending");
  const child = insert(parent, "pending");
  const done = insert(f.assignmentId, "completed");
  db.close();
  return { f, parent, child, done };
}

test("upgrading withdraws the delegates still open, tells the lead, and keeps every delegate readable", async () => {
  const { f, parent, child, done } = await databaseWithOpenDelegates();
  const service = f.makeService();
  process.env[leftoverEnv] = "leftover-route-value-1803";
  try {
    await service.start();
    // A routing credential saved before removal stays redacted, though nothing uses it.
    assert.ok(
      (service.failureExclusions() ?? []).includes("leftover-route-value-1803"),
    );
    const state = readStartupState(join(f.root, "data"));
    assert.equal(state?.snapshot?.from, 39, "level 39 was snapshotted first");
    await until(
      () => service.domain().assignment(parent).state === "withdrawn",
      "open delegates settled",
    );
    assert.equal(service.domain().assignment(child).state, "withdrawn");
    assert.equal(service.domain().assignment(done).state, "completed");
    assert.notEqual(
      service.domain().assignment(f.assignmentId).state,
      "withdrawn",
      "the task stays with its lead",
    );

    const api = new OperatorApi(service);
    for (const id of [parent, child]) {
      const record = (await api.readAssignment(id)).data.withdrawal?.record;
      assert.equal(record?.actor, "cab");
      assert.equal(record?.reason, delegationRemovedReason);
    }
    assert.equal(
      (await api.readAssignment(done)).data.withdrawal?.record,
      null,
    );
    const messages = (await api.readTask(f.taskId)).data.messages.filter(
      (m) => m.eventType === "delegate-withdrawn",
    );
    assert.deepEqual(
      messages.map((m) => m.recipientAssignmentId),
      [parent, f.assignmentId],
      "the child's notice went to its withdrawn parent; the lead hears of the parent",
    );
    const timeline = JSON.stringify(
      (await api.readTaskTimeline(f.taskId, new URLSearchParams())).data,
    );
    for (const id of [parent, child, done])
      assert.ok(timeline.includes(id), `the timeline still shows ${id}`);
  } finally {
    delete process.env[leftoverEnv];
    await service.stop();
    rmSync(f.root, { recursive: true, force: true });
  }
});
