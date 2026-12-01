import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { OperatorApi } from "../../src/standalone/operator-api.js";
import type { StandaloneService } from "../../src/standalone/service.js";
import {
  command,
  db,
  refusedInitial,
  unpause,
  waitUntil,
} from "../fixtures/refused-turn.js";
import { startedOf } from "../fixtures/service-internals.js";

function message(
  f: Awaited<ReturnType<typeof refusedInitial>>,
  service = f.service,
) {
  return {
    key: randomUUID(),
    taskId: f.taskId,
    recipientAssignmentId: f.assignmentId,
    expectedAssignmentVersion: Number(
      service.domain().assignment(f.assignmentId).version,
    ),
    message: "FRESH_OPERATOR_CONTINUATION",
  };
}

test("fresh operator message continues a refused canonical initial with exact current material and durable completion", async () => {
  const f = await refusedInitial();
  let service = f.service;
  try {
    const oldIntent = service.list().find((i) => i.workId === f.workId);
    const oldRefusal = db(service)
      .prepare("SELECT * FROM execution_request_refusals WHERE workId = ?")
      .get(f.workId);
    assert.ok(oldIntent);
    await service.stop();
    service = f.makeService();
    await service.start();
    assert.equal(
      db(service)
        .prepare("SELECT 1 FROM execution_pending_effects WHERE workId = ?")
        .get(f.workId),
      undefined,
    );
    const input = message(f, service);
    const receipt = await service.coordinationView().postOperatorMessage(input);
    assert.equal(
      (await service.coordinationView().postOperatorMessage(input)).eventId,
      receipt.eventId,
    );
    assert.equal(f.runtime.turns, 0, "paused admission remains enforced");
    assert.equal(
      service.turnRequests().filter((r) => r.workId === f.workId).length,
      1,
    );
    await service.stop();
    service = f.makeService();
    f.runtime.handleTurn = async (threadId, turnId) => {
      const result = await f.runtime.callTool({
        threadId,
        turnId,
        callId: "initial-continuation-completion",
        tool: "cab_request_completion",
        arguments: { reviewedResultIds: [] },
      });
      assert.equal(result.success, true);
    };
    await service.start();
    unpause(f, service);
    await service.configureCapacity({
      key: randomUUID(),
      minimumLeadSlots: 0,
      globalLimit: 1,
    });
    await waitUntil(
      () => service.domain().task(f.taskId).state === "done",
      "fresh initial continuation completion",
      () => service.turnRequests(),
    );
    assert.equal(f.runtime.turns, 1);
    const successor = service.turnRequests().find((r) => r.workId !== f.workId);
    assert.ok(successor);
    assert.equal(
      successor.taskVersion,
      Number(service.domain().task(f.taskId).version) - 1,
    );
    // The lead's turn carries the task as it is now, not its frozen brief.
    assert.match(
      f.runtime.prompts[0] ?? "",
      /^Task: CURRENT_TITLE\nOutcome: CURRENT_OUTCOME\n/,
    );
    assert.doesNotMatch(f.runtime.prompts[0] ?? "", /Old title|OLD_OUTCOME/);
    assert.match(f.runtime.prompts[0] ?? "", /PRESERVED_PROFILE/);
    assert.match(f.runtime.prompts[0] ?? "", /PRESERVED_PROJECT/);
    assert.match(f.runtime.prompts[0] ?? "", /FRESH_OPERATOR_CONTINUATION/);
    assert.deepEqual(
      service.turnRequests().find((r) => r.workId === f.workId),
      f.old,
    );
    assert.deepEqual(
      service.list().find((i) => i.workId === f.workId),
      oldIntent,
    );
    assert.deepEqual(
      db(service)
        .prepare("SELECT * FROM execution_request_refusals WHERE workId = ?")
        .get(f.workId),
      oldRefusal,
    );
    await service.stop();
    service = f.makeService();
    await service.start();
    assert.equal(
      (await service.coordinationView().postOperatorMessage(input)).eventId,
      receipt.eventId,
    );
    await service.configureCapacity({
      key: randomUUID(),
      minimumLeadSlots: 0,
      globalLimit: 1,
    });
    assert.equal(
      f.runtime.turns,
      1,
      "completed event does not replay after restart",
    );
    assert.equal(service.domain().task(f.taskId).state, "done");
  } finally {
    await service.stop();
    rmSync(f.root, { recursive: true, force: true });
  }
});

function proof(service: StandaloneService, workId: string) {
  return startedOf(service).state.isNeverAdmittedRefusedAssignmentWork(workId);
}

test("a request refused before it ran reads as not started, not as a wait or uncertain", async () => {
  const f = await refusedInitial();
  try {
    const read = (await new OperatorApi(f.service).readTask(f.taskId)).data;
    assert.equal(read.execution.state, "not-started");
    assert.deepEqual(read.execution.reasonCodes, ["refused-before-start"]);
    // Start again, a recovery or a fresh message clears it, so no wait implies a Fix.
    assert.deepEqual(
      read.waits.map((w) => w.code),
      ["project-paused"],
    );
  } finally {
    await f.service.stop();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("canonical initial refusal proof rejects altered identity and every admission witness", async (t) => {
  for (const witness of [
    "noncanonical",
    "binding",
    "request-refusal",
    "intent-refusal",
    "unknown-reason",
    "thread",
    "turn",
    "writer",
    "capacity",
    "recovery",
    "effect",
    "stop",
  ] as const) {
    await t.test(witness, async () => {
      const f = await refusedInitial();
      try {
        assert.equal(proof(f.service, f.workId), true);
        const database = db(f.service);
        if (witness === "noncanonical") {
          assert.equal(proof(f.service, `${f.workId}:extra`), false);
          // Retain relational identity while changing all referencing work IDs.
          database.exec("PRAGMA foreign_keys = OFF");
          for (const table of [
            "turn_requests",
            "execution_intents",
            "task_execution_bindings",
            "execution_request_refusals",
            "execution_request_predecessors",
            "task_work_revision_pending",
          ])
            database
              .prepare(`UPDATE ${table} SET workId = ? WHERE workId = ?`)
              .run(`${f.workId}:extra`, f.workId);
          database.exec("PRAGMA foreign_keys = ON");
          assert.equal(proof(f.service, `${f.workId}:extra`), false);
        } else if (witness === "binding")
          database
            .prepare(
              "UPDATE task_execution_bindings SET assignmentVersion = assignmentVersion + 1 WHERE workId = ?",
            )
            .run(f.workId);
        else if (witness === "request-refusal")
          database
            .prepare(
              "UPDATE turn_requests SET reason = 'different' WHERE workId = ?",
            )
            .run(f.workId);
        else if (witness === "intent-refusal")
          database
            .prepare(
              "UPDATE execution_intents SET reason = 'different' WHERE workId = ?",
            )
            .run(f.workId);
        else if (witness === "unknown-reason") {
          const reason =
            "Request refused: captured revisions no longer match (task-revision-changed, unknown-reason)";
          for (const table of [
            "turn_requests",
            "execution_intents",
            "execution_request_refusals",
          ])
            database
              .prepare(`UPDATE ${table} SET reason = ? WHERE workId = ?`)
              .run(reason, f.workId);
        } else if (witness === "thread" || witness === "turn")
          database
            .prepare(
              `UPDATE execution_intents SET ${witness}Id = 'observed-runtime-identity' WHERE workId = ?`,
            )
            .run(f.workId);
        else if (witness === "writer")
          database
            .prepare(
              "INSERT INTO task_writer_admissions (workId, workspace) SELECT workId, workspace FROM execution_intents WHERE workId = ?",
            )
            .run(f.workId);
        else if (witness === "capacity")
          database
            .prepare(
              "INSERT INTO execution_capacity_reservations (workId, projectId) VALUES (?, ?)",
            )
            .run(f.workId, f.projectId);
        else if (witness === "recovery")
          database
            .prepare(
              "INSERT INTO execution_recovery_identities (workId, requestSequence) VALUES (?, ?)",
            )
            .run(f.workId, f.old.sequence);
        else if (witness === "effect")
          database
            .prepare(
              "INSERT INTO execution_pending_effects (workId, effectKey, state, reason) VALUES (?, 'other-callback', 'pending', 'unresolved')",
            )
            .run(f.workId);
        else
          database
            .prepare(
              "INSERT INTO execution_stop_targets (taskId, workId, interruptState, terminalState, requestedAt) VALUES (?, ?, 'unbound', 'unknown', 1)",
            )
            .run(f.taskId, f.workId);
        if (witness !== "noncanonical")
          assert.equal(proof(f.service, f.workId), false);
        unpause(f);
        if (witness === "noncanonical") {
          await assert.rejects(
            f.service.coordinationView().postOperatorMessage(message(f)),
            /identity already used/,
          );
        } else {
          await f.service.coordinationView().postOperatorMessage(message(f));
          await f.service.configureCapacity({
            key: randomUUID(),
            minimumLeadSlots: 0,
            globalLimit: 1,
          });
        }
        assert.equal(
          f.runtime.turns,
          0,
          `${witness} never permits a successor`,
        );
      } finally {
        await f.service.stop();
        rmSync(f.root, { recursive: true, force: true });
      }
    });
  }
});

test("initial inbox batch remains bound and fresh messages cannot orphan or replay it", async () => {
  const f = await refusedInitial(true);
  try {
    const batch = db(f.service)
      .prepare(
        "SELECT * FROM coordination_delivery_batches WHERE deliveryWorkId = ?",
      )
      .get(f.workId);
    assert.ok(batch);
    assert.equal(proof(f.service, f.workId), true);
    unpause(f);
    await f.service.coordinationView().postOperatorMessage(message(f));
    await f.service.configureCapacity({
      key: randomUUID(),
      minimumLeadSlots: 0,
      globalLimit: 1,
    });
    assert.equal(f.runtime.turns, 0);
    assert.deepEqual(
      db(f.service)
        .prepare(
          "SELECT * FROM coordination_delivery_batches WHERE deliveryWorkId = ?",
        )
        .get(f.workId),
      batch,
    );
    assert.equal(f.service.turnRequests().length, 1);
    assert.equal(
      f.service
        .coordinationView()
        .readTask(f.taskId)
        .messages.filter((m) => m.deliveryState === "delivered").length,
      0,
    );
  } finally {
    await f.service.stop();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("fresh initial continuation still enforces Stop, stale profile, dependency and independent writer holds", async (t) => {
  for (const gate of [
    "stop",
    "profile",
    "dependency",
    "writer-hold",
  ] as const) {
    await t.test(gate, async () => {
      const f = await refusedInitial();
      try {
        unpause(f);
        if (gate === "stop") await f.service.stopTask(f.taskId);
        else if (gate === "profile")
          command(f.service, {
            type: "profile.configure",
            profileId: f.profileId,
            expectedVersion: 1,
            instructions: "CHANGED_PROFILE",
          });
        else if (gate === "dependency") {
          const blockerTaskId = randomUUID();
          command(f.service, {
            type: "task.create",
            projectId: f.projectId,
            taskId: blockerTaskId,
            title: "Blocker",
            outcome: "Unfinished",
          });
          command(f.service, {
            type: "dependency.add",
            projectId: f.projectId,
            taskId: f.taskId,
            blockerTaskId,
            expectedVersion: Number(f.service.domain().task(f.taskId).version),
          });
        } else {
          // A historical refusal cannot remove an independent task hold.
          db(f.service)
            .prepare(
              "INSERT INTO task_writer_holds (taskId, reason) VALUES (?, 'Independent pending callback')",
            )
            .run(f.taskId);
        }
        await f.service.coordinationView().postOperatorMessage(message(f));
        await f.service.configureCapacity({
          key: randomUUID(),
          minimumLeadSlots: 0,
          globalLimit: 1,
        });
        assert.equal(f.runtime.turns, 0);
        assert.equal(f.service.domain().task(f.taskId).state, "open");
      } finally {
        await f.service.stop();
        rmSync(f.root, { recursive: true, force: true });
      }
    });
  }
});
